import { useState } from "react";

import type { NativeProvider, ObjectListing } from "../../api/management/sourceManagementTypes";
import { Button, EmptyState } from "../../shared/ui";
import { DiscoveryInspector } from "./DiscoveryInspector";
import { DiscoveryModes } from "./DiscoveryModes";
import {
  bucketName, keyText, oracleName, validateOffsetPage, validObject,
  type ExplorerMode, type ExplorerResource,
} from "./discoveryOperations";
import {
  DiscoveryReadState, invalidMetadata, names, resourceId, useDiscoveryRead, type DiscoveryWorkspace,
} from "./useDiscoveryRead";

const scope = "native-catalog";

function Choices({ label, values, selected, choose }: {
  label: string; values: string[]; selected?: string | undefined; choose: (value: string) => void;
}) {
  if (values.length === 0) return <p>No authorized {label.toLowerCase()} in this view.</p>;
  return <ul className="ml-native-choices" aria-label={label}>
    {values.map(value => <li key={value}>
      <Button size="sm" aria-pressed={selected === value} onClick={() => choose(value)}>
        <span className="ml-explorer-identity">{value || "Bucket root"}</span>
      </Button>
    </li>)}
  </ul>;
}

function OracleTree({ workspace, connection }: { workspace: DiscoveryWorkspace; connection: string }) {
  const [mode, setMode] = useState<ExplorerMode>("browse");
  const [owner, setOwner] = useState("");
  const [table, setTable] = useState("");
  const [ownerOffset, setOwnerOffset] = useState(0);
  const [tableOffset, setTableOffset] = useState(0);
  const client = workspace.runtime.managementClient;
  const owners = useDiscoveryRead(workspace, scope, ["oracle", connection, "owners", ownerOffset],
    async options => validateOffsetPage((await client.oracleMetadata(
      connection, "owners", { offset: ownerOffset }, options,
    )).data, 25, ownerOffset, oracleName));
  const activeOwner = owners.view.data?.items.some(item => item.name === owner) ? owner : "";
  const tables = useDiscoveryRead(workspace, scope, ["oracle", connection, "tables", activeOwner, tableOffset],
    async options => validateOffsetPage((await client.oracleMetadata(
      connection, "tables", { owner: activeOwner, offset: tableOffset }, options,
    )).data, 25, tableOffset, oracleName), !!activeOwner, false, mode !== "browse");
  const item = tables.view.data?.items.find(value => value.name === table);
  const active = { provider: "oracle" as const, connection, owner: activeOwner };

  return <DiscoveryModes workspace={workspace} scope={active} findAvailable={!!activeOwner}
    mode={mode} setMode={nextMode => {
      if (mode === "browse" && nextMode !== "browse") {
        tables.abort();
        setTable("");
      }
      setMode(nextMode);
    }} parentEvidence={<DiscoveryReadState {...owners} />} browse={<div className="ml-catalog-workspace">
      <section className="ml-native-tier" aria-label="Oracle hierarchy">
        <div className="ml-explorer-toolbar"><h2>Owners</h2>
          {(activeOwner ? tables.view.data : owners.view.data) && <Button size="sm" onClick={() => {
            setTable("");
            (activeOwner ? tables : owners).refresh();
          }}>Refresh scope</Button>}
        </div>
        <DiscoveryReadState {...owners} />
        {owners.view.data && <>
          <Choices label="Owners" values={owners.view.data.items.map(value => value.name)}
            selected={activeOwner} choose={value => { setOwner(value); setTable(""); setTableOffset(0); }} />
          <div className="ml-native-actions">
            {ownerOffset > 0 && <Button size="sm" onClick={() => {
              setOwner(""); setTableOffset(0); setOwnerOffset(ownerOffset - 25);
            }}>Previous owners</Button>}
            {owners.view.data.next_offset !== null && <Button size="sm" onClick={() => {
              setOwner(""); setTableOffset(0); setOwnerOffset(owners.view.data!.next_offset!);
            }}>Next owners</Button>}
          </div>
        </>}
        {activeOwner && <>
          <h2>Tables</h2>
          <DiscoveryReadState {...tables} />
          {tables.view.data && <>
            <Choices label="Tables" values={tables.view.data.items.map(value => value.name)}
              selected={table} choose={setTable} />
            <div className="ml-native-actions">
              {tableOffset > 0 && <Button size="sm" onClick={() => {
                setTable(""); setTableOffset(tableOffset - 25);
              }}>Previous tables</Button>}
              {tables.view.data.next_offset !== null && <Button size="sm" onClick={() => {
                setTable(""); setTableOffset(tables.view.data!.next_offset!);
              }}>Next tables</Button>}
            </div>
          </>}
        </>}
      </section>
      <DiscoveryInspector workspace={workspace} resource={item ? { ...active, kind: "table", item } : null} />
    </div>} />;
}

function verifyListing(data: ObjectListing, prefix: string) {
  if (!data || data.version_discovery !== "unavailable" || !Array.isArray(data.objects) ||
    !Array.isArray(data.prefixes) || data.prefixes.length + data.objects.length > 25 ||
    (data.next_cursor !== null && (typeof data.next_cursor !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(data.next_cursor))) ||
    !data.objects.every(item => validObject(item) && item.key.startsWith(prefix))) invalidMetadata();
  names(data.objects.map(item => item.key), key => key.startsWith(prefix));
  names(data.prefixes, name => keyText(name) && name.startsWith(prefix) && name !== prefix && name.endsWith("/"));
  return data;
}

function S3Tree({ workspace, connection }: { workspace: DiscoveryWorkspace; connection: string }) {
  const [mode, setMode] = useState<ExplorerMode>("browse");
  const [bucket, setBucket] = useState("");
  const [root, setRoot] = useState<string | null>(null);
  const [prefix, setPrefix] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const client = workspace.runtime.managementClient;
  const buckets = useDiscoveryRead(workspace, scope, ["s3", connection, "buckets"],
    async options => names((await client.s3Buckets(connection, options)).data, bucketName));
  const activeBucket = buckets.view.data?.includes(bucket) ? bucket : "";
  const prefixes = useDiscoveryRead(workspace, scope, ["s3", connection, activeBucket, "prefixes"],
    async options => names((await client.s3Prefixes(connection, activeBucket, options)).data,
      name => keyText(name) && (name === "" || name.endsWith("/"))), !!activeBucket);
  const activeRoot = root !== null && prefixes.view.data?.includes(root) === true;
  const listing = useDiscoveryRead(workspace, scope, ["s3", connection, activeBucket, prefix, cursor],
    async options => verifyListing((await client.s3Objects(connection, activeBucket, prefix, cursor, options)).data, prefix),
    activeRoot, false, mode !== "browse");
  const active = { provider: "s3" as const, connection, bucket: activeBucket, prefix: activeRoot ? prefix : "" };
  const selected = listing.view.data?.objects.find(item => item.key === selectedKey);
  const resource: ExplorerResource | null = selected ? { ...active, kind: "object", item: selected } : null;

  function browse(value: string) {
    setPrefix(value);
    setCursor(null);
    setSelectedKey(null);
    setMode("browse");
  }

  return <DiscoveryModes workspace={workspace} scope={active} findAvailable={activeRoot} mode={mode}
    setMode={value => {
      if (mode === "browse" && value !== "browse") listing.abort();
      setSelectedKey(null);
      setMode(value);
    }} openPrefix={browse} parentEvidence={<>
      <DiscoveryReadState {...buckets} />
      {activeBucket && <DiscoveryReadState {...prefixes} />}
    </>}
    browse={<div className="ml-catalog-workspace">
      <section className="ml-native-tier" aria-label="S3 hierarchy">
        <div className="ml-explorer-toolbar"><h2>Buckets</h2>
          {(activeRoot ? listing.view.data : activeBucket ? prefixes.view.data : buckets.view.data) &&
            <Button size="sm" onClick={() => {
              setSelectedKey(null);
              (activeRoot ? listing : activeBucket ? prefixes : buckets).refresh();
            }}>Refresh scope</Button>}
        </div>
        <DiscoveryReadState {...buckets} />
        {buckets.view.data && <Choices label="Buckets" values={buckets.view.data} selected={activeBucket}
          choose={value => { setBucket(value); setRoot(null); browse(""); }} />}
        {activeBucket && <>
          <h2>Approved prefixes</h2>
          <DiscoveryReadState {...prefixes} />
          {prefixes.view.data && <Choices label="Approved prefixes" values={prefixes.view.data}
            selected={root ?? undefined} choose={value => { setRoot(value); browse(value); }} />}
        </>}
        {activeRoot && <>
          <h2>Objects</h2>
          <p>Prefix <code className="ml-explorer-identity">{prefix || "(bucket root)"}</code></p>
          <div className="ml-native-actions">
            {prefix !== root && <Button size="sm" onClick={() => browse(root!)}>Return to approved prefix</Button>}
            {cursor && <Button size="sm" onClick={() => browse(prefix)}>First page</Button>}
          </div>
          <DiscoveryReadState {...listing} />
          {listing.view.data && <>
            <Choices label="Child prefixes" values={listing.view.data.prefixes} choose={browse} />
            <div className="ml-native-scroll"><table className="ml-native-table">
              <caption>Authorized object metadata</caption>
              <thead><tr><th scope="col">Object key</th><th scope="col">Bytes</th></tr></thead>
              <tbody>{listing.view.data.objects.map(item => <tr key={item.key}>
                <th scope="row"><Button size="sm" aria-pressed={item.key === selectedKey}
                  onClick={() => setSelectedKey(item.key)}><span className="ml-explorer-identity">{item.key}</span></Button></th>
                <td>{item.size}</td>
              </tr>)}</tbody>
            </table></div>
            {listing.view.data.objects.length === 0 && <p>No authorized objects in this page.</p>}
            {listing.view.data.next_cursor && <Button size="sm" onClick={() => {
              setSelectedKey(null); setCursor(listing.view.data!.next_cursor);
            }}>Next objects</Button>}
          </>}
        </>}
      </section>
      <DiscoveryInspector workspace={workspace} resource={resource} />
    </div>} />;
}

export function NativeCatalogExplorer({ workspace, provider }: {
  workspace: DiscoveryWorkspace; provider: NativeProvider;
}) {
  const [connection, setConnection] = useState<string>();
  const read = useDiscoveryRead(workspace, scope, [provider, "connections"],
    async options => names((await workspace.runtime.managementClient.nativeDiscoveryConnections(
      provider, options,
    )).data, name => resourceId.test(name)));
  return <>
    <section className="ml-native-tier" aria-label="Authorized connections">
      <div className="ml-explorer-toolbar"><h2>Connections</h2>
        {read.view.data && <Button size="sm" onClick={read.refresh}>Refresh connections</Button>}
      </div>
      <DiscoveryReadState {...read} />
      {read.view.data && (read.view.data.length === 0 ?
        <EmptyState title="No authorized connections" description="This configured provider has no connections for the current account." /> :
        <Choices label="Connections" values={read.view.data} selected={connection} choose={setConnection} />)}
    </section>
    {connection && read.view.data?.includes(connection) && (provider === "oracle" ?
      <OracleTree key={connection} workspace={workspace} connection={connection} /> :
      <S3Tree key={connection} workspace={workspace} connection={connection} />)}
  </>;
}
