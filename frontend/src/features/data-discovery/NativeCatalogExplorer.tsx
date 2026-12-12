import { useState, type ReactNode } from "react";

import type { NativeProvider, ObjectListing } from "../../api/management/sourceManagementTypes";
import { Button, EmptyState, UnavailableState } from "../../shared/ui";
import { DiscoveryReadState, invalidMetadata, names, resourceId, useDiscoveryRead,
  type DiscoveryWorkspace } from "./useDiscoveryRead";

const scope = "native-catalog";
const keyText = (text: string) => new TextEncoder().encode(text).length <= 1024 &&
  !/[\u0000-\u001f\u007f]/u.test(text);

function Choices({ label, values, selected, choose }: {
  label: string; values: string[]; selected?: string | undefined; choose: (value: string) => void;
}) {
  if (values.length === 0) return <p>No authorized {label.toLowerCase()} in this view.</p>;
  return <ul className="ml-native-choices" aria-label={label}>
    {values.map(value => <li key={value}>
      <Button size="sm" variant="secondary" aria-pressed={selected === value}
        onClick={() => choose(value)}>{value || "Bucket root"}</Button>
    </li>)}
  </ul>;
}

function OracleLevel({ workspace, connection, kind, owner, table, selected, choose, descendants }: {
  workspace: DiscoveryWorkspace; connection: string; kind: "owners" | "tables" | "columns";
  owner?: string; table?: string; selected?: string | undefined; choose?: (name: string) => void;
  descendants?: ReactNode;
}) {
  const [offset, setOffset] = useState(0);
  const read = useDiscoveryRead(workspace, scope, ["oracle", connection, kind, owner ?? null, table ?? null, offset],
    async options => {
      const data = (await workspace.runtime.managementClient.oracleMetadata(connection, kind, {
        offset, ...(owner !== undefined ? { owner } : {}), ...(table !== undefined ? { table } : {}),
      }, options)).data;
      const expected = data.has_more ? offset + data.limit : null;
      if (data.next_offset !== expected || data.limit !== 25 ||
        data.items.some(item => !/^[A-Z][A-Z0-9_]{0,127}$/.test(item.name))) invalidMetadata();
      return data;
    });
  const data = read.view.data;
  return <><section className="ml-native-tier">
    <h2>{kind === "owners" ? "Owners" : kind === "tables" ? "Tables" : "Columns"}</h2>
    <DiscoveryReadState {...read} />
    {data && (kind === "columns" ? (
      <div className="ml-native-scroll">
        <table className="ml-native-table">
          <caption>Authorized Oracle columns</caption>
          <thead><tr><th scope="col">Column</th><th scope="col">Oracle type</th>
            <th scope="col">Nullable</th><th scope="col">Ingestion type</th></tr></thead>
          <tbody>{data.items.map(item => <tr key={item.name}><th scope="row">{item.name}</th>
            <td>{item.native_type ?? "Unavailable"}</td>
            <td>{item.nullable === null || item.nullable === undefined ? "Unknown" : item.nullable ? "Yes" : "No"}</td>
            <td>{item.supported ? item.ingestion_type : "Unsupported"}</td></tr>)}</tbody>
        </table>
        {data.items.length === 0 && <p>No authorized columns in this view.</p>}
      </div>
    ) : choose && <Choices label={kind} values={data.items.map(item => item.name)}
          selected={selected} choose={choose} />)}
    {data && <div className="ml-native-actions">
      {offset > 0 && <Button size="sm" variant="secondary" onClick={() => setOffset(offset - data.limit)}>Previous {kind}</Button>}
      {data.next_offset !== null && data.next_offset <= 1_000_000 &&
        <Button size="sm" variant="secondary" onClick={() => setOffset(data.next_offset ?? 0)}>Next {kind}</Button>}
    </div>}
  </section>
  {selected && data?.items.some(item => item.name === selected) ? descendants : null}
  </>;
}

function OracleTree({ workspace, connection }: { workspace: DiscoveryWorkspace; connection: string }) {
  const [owner, setOwner] = useState<string>();
  const [table, setTable] = useState<string>();
  return <>
    <OracleLevel workspace={workspace} connection={connection} kind="owners" selected={owner}
      choose={name => { setOwner(name); setTable(undefined); }}
      descendants={owner && <OracleLevel key={owner} workspace={workspace} connection={connection} kind="tables"
        owner={owner} selected={table} choose={setTable}
        descendants={table && <OracleLevel key={table} workspace={workspace}
          connection={connection} kind="columns" owner={owner} table={table} />} />} />
    <p>Acquisition compatibility, SCN and historical reproducibility depend on approved templates and provider behavior.</p>
  </>;
}

function verifyListing(data: ObjectListing, prefix: string) {
  if (!data || data.version_discovery !== "unavailable" || !Array.isArray(data.objects) ||
    !Array.isArray(data.prefixes) || data.prefixes.length + data.objects.length > 25 ||
    (data.next_cursor !== null && !/^[A-Za-z0-9_-]{43}$/.test(data.next_cursor)) ||
    data.objects.some(item => !item || typeof item.key !== "string" || !keyText(item.key) ||
      !item.key.startsWith(prefix) || !Number.isSafeInteger(item.size) || item.size < 0 ||
      (item.etag !== null && (typeof item.etag !== "string" || item.etag.length > 1024)) ||
      (item.last_modified !== null && (typeof item.last_modified !== "string" || !Number.isFinite(Date.parse(item.last_modified))))) ||
    new Set(data.objects.map(item => item.key)).size !== data.objects.length) invalidMetadata();
  names(data.prefixes, name => keyText(name) && name.startsWith(prefix) && name !== prefix && name.endsWith("/"));
  return data;
}

function ObjectList({ workspace, connection, bucket, root }: {
  workspace: DiscoveryWorkspace; connection: string; bucket: string; root: string;
}) {
  const [prefix, setPrefix] = useState(root);
  const [cursor, setCursor] = useState<string | null>(null);
  const read = useDiscoveryRead(workspace, scope, ["s3", connection, bucket, prefix, cursor],
    async options => verifyListing((await workspace.runtime.managementClient.s3Objects(
      connection, bucket, prefix, cursor, options,
    )).data, prefix));
  function browse(value: string) { setPrefix(value); setCursor(null); }
  const data = read.view.data;
  return <section className="ml-native-tier">
    <h2>Objects</h2>
    <p>Prefix <code>{prefix || "(bucket root)"}</code></p>
    <div className="ml-native-actions">
      {prefix !== root && <Button size="sm" variant="secondary" onClick={() => browse(root)}>Return to approved prefix</Button>}
      {cursor && <Button size="sm" variant="secondary" onClick={() => setCursor(null)}>First page</Button>}
    </div>
    <DiscoveryReadState {...read} />
    {data && <>
      <Choices label="Child prefixes" values={data.prefixes} choose={browse} />
      <div className="ml-native-scroll">
        <table className="ml-native-table">
          <caption>Authorized object metadata</caption>
          <thead><tr><th scope="col">Object key</th><th scope="col">Bytes</th>
            <th scope="col">Last modified</th><th scope="col">ETag</th></tr></thead>
          <tbody>{data.objects.map(item => <tr key={item.key}><th scope="row">{item.key}</th>
            <td>{item.size}</td><td>{item.last_modified ?? "Unavailable"}</td>
            <td><code>{item.etag ?? "Unavailable"}</code></td></tr>)}</tbody>
        </table>
      </div>
      {data.objects.length === 0 && <p>No authorized objects in this page.</p>}
      {data.next_cursor && <Button size="sm" variant="secondary" onClick={() => setCursor(data.next_cursor)}>Next objects</Button>}
      <p>Version discovery is unavailable. ETags are provider validators. Approved templates determine acquisition revision.</p>
    </>}
  </section>;
}

function S3Prefixes({ workspace, connection, bucket }: {
  workspace: DiscoveryWorkspace; connection: string; bucket: string;
}) {
  const [prefix, setPrefix] = useState<string>();
  const read = useDiscoveryRead(workspace, scope, ["s3", connection, bucket, "prefixes"],
    async options => names((await workspace.runtime.managementClient.s3Prefixes(connection, bucket, options)).data,
      name => keyText(name) && (name === "" || name.endsWith("/"))));
  return <>
    <section className="ml-native-tier"><h2>Approved prefixes</h2>
      <DiscoveryReadState {...read} />
      {read.view.data && <Choices label="Approved prefixes" values={read.view.data} selected={prefix} choose={setPrefix} />}
    </section>
    {prefix !== undefined && read.view.data?.includes(prefix) && <ObjectList key={prefix}
      workspace={workspace} connection={connection} bucket={bucket} root={prefix} />}
  </>;
}

function S3Tree({ workspace, connection }: { workspace: DiscoveryWorkspace; connection: string }) {
  const [bucket, setBucket] = useState<string>();
  const read = useDiscoveryRead(workspace, scope, ["s3", connection, "buckets"],
    async options => names((await workspace.runtime.managementClient.s3Buckets(connection, options)).data,
      name => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)));
  return <>
    <section className="ml-native-tier"><h2>Buckets</h2>
      <DiscoveryReadState {...read} />
      {read.view.data && <Choices label="Buckets" values={read.view.data} selected={bucket} choose={setBucket} />}
    </section>
    {bucket && read.view.data?.includes(bucket) && <S3Prefixes key={bucket} workspace={workspace}
      connection={connection} bucket={bucket} />}
  </>;
}

function NativeConnections({ workspace, provider }: {
  workspace: DiscoveryWorkspace; provider: NativeProvider;
}) {
  const [connection, setConnection] = useState<string>();
  const read = useDiscoveryRead(workspace, scope, [provider, "connections"],
    async options => names((await workspace.runtime.managementClient.nativeDiscoveryConnections(provider, options)).data,
      name => resourceId.test(name)));
  return <div className="ml-native-grid">
    <section className="ml-native-tier"><h2>Connections</h2>
      <DiscoveryReadState {...read} />
      {read.view.data && (read.view.data.length === 0
        ? <EmptyState title="No authorized connections" description="The provider is enabled and has no connections available to this account." />
        : <Choices label="Connections" values={read.view.data} selected={connection} choose={setConnection} />)}
    </section>
    {connection && read.view.data?.includes(connection) && (provider === "oracle"
      ? <OracleTree key={connection} workspace={workspace} connection={connection} />
      : <S3Tree key={connection} workspace={workspace} connection={connection} />)}
  </div>;
}

export function NativeCatalogExplorer({ workspace, provider }: {
  workspace: DiscoveryWorkspace; provider: NativeProvider;
}) {
  const availability = useDiscoveryRead(workspace, scope, ["providers"], async options => {
    const value = (await workspace.runtime.managementClient.discoverCatalogProviders(options)).data;
    if (!value || [value.oracle, value.s3, value.databricks].some(item => typeof item !== "boolean")) invalidMetadata();
    return value;
  });
  return <>
    <h1>Data Catalog</h1>
    <p>Browse authorized {provider === "oracle" ? "Oracle" : "S3"} metadata. Ask an operator to enroll an exact template for source registration.</p>
    <DiscoveryReadState {...availability} />
    {availability.view.data?.[provider] === false && <UnavailableState title="Provider disabled"
      message="This discovery provider is disabled in the deployment." onRetry={availability.refresh} />}
    {availability.view.data?.[provider] === true && <NativeConnections workspace={workspace} provider={provider} />}
  </>;
}
