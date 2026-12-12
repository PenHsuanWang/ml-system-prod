import { useState, type FormEvent } from "react";

import type { ColumnType, Predicate, SourceProvider, SourceRegistration } from "../../api/management/sourceManagementTypes";
import { Button } from "../../shared/ui";
import { DiscoveryReadState, invalidMetadata, names, resourceId, useDiscoveryRead,
  type DiscoveryWorkspace } from "./useDiscoveryRead";

const COLUMN_TYPES = ["boolean", "integer", "float", "decimal", "string", "date", "timestamp", "binary"] as const;
const OPERATORS = ["eq", "ge", "gt", "le", "lt", "is_null"] as const;
const LIMITS = [
  ["max_bytes", "Maximum bytes", 16777216, 134217728],
  ["max_records", "Maximum records", 100000, 1000000],
  ["max_line_bytes", "Maximum line bytes", 1048576, 4194304],
  ["timeout_seconds", "Timeout seconds", 30, 300],
] as const;

export const SOURCE_PROVIDERS: readonly SourceProvider[] = ["databricks-sql", "oracle-sql", "s3-object"];
export function providerLabel(provider: SourceProvider | string) {
  if (provider === "databricks-sql") return "Databricks SQL";
  if (provider === "oracle-sql") return "Oracle SQL";
  if (provider === "s3-object") return "S3 compatible";
  return provider;
}

function inputValue(data: FormData, key: string): string { return String(data.get(key) ?? ""); }
function metadataName(value: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) throw new Error("Enter valid Databricks metadata identifiers.");
  return value;
}

function parseOperand(value: string): string | number | boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error("Use a number, boolean or quoted string for the predicate value."); }
  if (typeof parsed !== "string" && typeof parsed !== "boolean" &&
      !(typeof parsed === "number" && Number.isFinite(parsed) && (!Number.isInteger(parsed) || Number.isSafeInteger(parsed)))) {
    throw new Error("Use a finite supported JSON scalar for the predicate value.");
  }
  return parsed;
}

export function SourceRegistrationForm({ workspace, provider, family, busy, reloadRequired, onReload, review }: {
  workspace: DiscoveryWorkspace; provider: SourceProvider; family: string | null; busy: boolean;
  reloadRequired: boolean; onReload: () => void;
  review: (body: SourceRegistration, newVersion: boolean) => void;
}) {
  const [connection, setConnection] = useState("");
  const [template, setTemplate] = useState("");
  const [error, setError] = useState("");
  const [columnCount, setColumnCount] = useState(1);
  const [predicateCount, setPredicateCount] = useState(0);
  const client = workspace.runtime.managementClient;
  const connections = useDiscoveryRead(workspace, "source-configuration-options", [provider, "connections"],
    async options => {
      const data = (await client.sourceConnections(provider, options)).data;
      if (!Array.isArray(data) || data.some(item => !item || typeof item.connection_ref !== "string")) invalidMetadata();
      return names(data.map(item => item.connection_ref), name => resourceId.test(name));
    });
  const selectedConnection = connections.view.data?.includes(connection) === true;
  const templates = useDiscoveryRead(workspace, "source-configuration-options", [provider, connection, "templates"],
    async options => {
      if (provider === "databricks-sql") return [];
      const data = (await client.sourceTemplates(provider, connection, options)).data;
      if (!Array.isArray(data) || data.length > 256 || data.some(item => !item ||
        item.adapter_type !== provider || item.connection_ref !== connection ||
        !resourceId.test(item.template_ref) || !/^[a-f0-9]{64}$/.test(item.template_digest) ||
        item.external_qualification !== "not_verified")) invalidMetadata();
      return data;
    }, selectedConnection && provider !== "databricks-sql");
  const verifiedTemplate = templates.view.data?.find(item => item.template_ref === template);
  const ready = !reloadRequired && selectedConnection && (provider === "databricks-sql" || verifiedTemplate !== undefined);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || busy) return;
    setError("");
    try {
      const data = new FormData(event.currentTarget);
      const source_id = family ?? inputValue(data, "source_id");
      const version = inputValue(data, "version");
      const allowed_actor_ids = inputValue(data, "actors").split(/[\s,]+/).filter(Boolean);
      if (![source_id, version, ...allowed_actor_ids].every(value => resourceId.test(value)) ||
        allowed_actor_ids.length < 1 || allowed_actor_ids.length > 256 ||
        new Set(allowed_actor_ids).size !== allowed_actor_ids.length) {
        throw new Error("Enter valid source and version IDs and between one and 256 distinct actor IDs.");
      }
      const readLimit = ([key, label, , max]: (typeof LIMITS)[number]) => {
        const number = Number(data.get(key));
        if (!Number.isFinite(number) || number <= 0 || number > max ||
          (key !== "timeout_seconds" && !Number.isSafeInteger(number))) throw new Error(`${label} is out of range.`);
        return number;
      };
      const limits = {
        max_bytes: readLimit(LIMITS[0]), max_records: readLimit(LIMITS[1]),
        max_line_bytes: readLimit(LIMITS[2]), timeout_seconds: readLimit(LIMITS[3]),
      };
      const base = { source_id, version, allowed_actor_ids, limits, connection_ref: connection };
      if (provider === "databricks-sql") {
        const delta_version = Number(data.get("delta_version"));
        if (!Number.isSafeInteger(delta_version) || delta_version < 0) throw new Error("Enter an exact nonnegative safe integer Delta version.");
        const projection = Array.from({ length: columnCount }, (_, index) => {
          const type = inputValue(data, `column-type-${index}`) as ColumnType;
          if (!COLUMN_TYPES.includes(type)) throw new Error("Select a supported column type.");
          return { name: metadataName(inputValue(data, `column-name-${index}`)), type };
        });
        if (new Set(projection.map(item => item.name)).size !== projection.length) throw new Error("Projection columns must be distinct.");
        const predicates = Array.from({ length: predicateCount }, (_, index): Predicate => {
          const operator = inputValue(data, `predicate-operator-${index}`) as Predicate["operator"];
          if (!OPERATORS.includes(operator)) throw new Error("Select an approved predicate operator.");
          return { column: metadataName(inputValue(data, `predicate-column-${index}`)), operator,
            ...(operator === "is_null" ? {} : { value: parseOperand(inputValue(data, `predicate-value-${index}`)) }) };
        });
        review({ ...base, adapter_type: provider, delta_version, projection, predicates,
          table: ["catalog", "schema", "table"].map(key => metadataName(inputValue(data, key))) }, family !== null);
      } else if (verifiedTemplate) {
        const fields = {
          ...base,
          template_ref: verifiedTemplate.template_ref,
          expected_template_digest: verifiedTemplate.template_digest,
        };
        review(provider === "oracle-sql"
          ? { ...fields, adapter_type: "oracle-sql" }
          : { ...fields, adapter_type: "s3-object" }, family !== null);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Invalid source request.");
    }
  }

  return <form onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>{family === null ? "Register source family" : `Register immutable version of ${family}`}</legend>
      {family === null && <label className="ml-native-field">Source ID<input name="source_id" required maxLength={128} /></label>}
      <label className="ml-native-field">Version<input name="version" required maxLength={128} /></label>
      <DiscoveryReadState {...connections} />
      <label className="ml-native-field">Approved connection
        <select required value={selectedConnection ? connection : ""} onChange={event => {
          setConnection(event.target.value); setTemplate("");
        }}>
          <option value="">Select connection</option>
          {connections.view.data?.map(ref => <option key={ref}>{ref}</option>)}
        </select>
      </label>
      {selectedConnection && provider !== "databricks-sql" && <>
        <DiscoveryReadState {...templates} />
        <label className="ml-native-field">Approved template
          <select required disabled={reloadRequired} value={verifiedTemplate ? template : ""} onChange={event => setTemplate(event.target.value)}>
            <option value="">Select template</option>
            {templates.view.data?.map(item => <option key={item.template_ref}>{item.template_ref}</option>)}
          </select>
        </label>
        {templates.view.data?.length === 0 && <p>No exact templates are authorized for this connection.</p>}
        {reloadRequired
          ? <Button type="button" variant="secondary" onClick={() => {
              setTemplate("");
              templates.refresh();
              onReload();
            }}>Reload approved templates</Button>
          : verifiedTemplate && <p>Approved digest <code>{verifiedTemplate.template_digest}</code></p>}
      </>}
      {provider === "databricks-sql" && <>
        {["catalog", "schema", "table"].map(key => <label className="ml-native-field" key={key}>{key}
          <input name={key} required maxLength={128} /></label>)}
        <label className="ml-native-field">Delta version<input name="delta_version" type="number" min={0} step={1} required /></label>
        <fieldset><legend>Typed projection</legend>
          {Array.from({ length: columnCount }, (_, index) => <div className="ml-native-actions" key={index}>
            <label>Column {index + 1}<input name={`column-name-${index}`} required maxLength={128} /></label>
            <label>Type {index + 1}<select name={`column-type-${index}`}>{COLUMN_TYPES.map(type => <option key={type}>{type}</option>)}</select></label>
          </div>)}
          <div className="ml-native-actions">
            <Button type="button" size="sm" variant="secondary" disabled={columnCount === 128} onClick={() => setColumnCount(columnCount + 1)}>Add column</Button>
            {columnCount > 1 && <Button type="button" size="sm" variant="secondary" onClick={() => setColumnCount(columnCount - 1)}>Remove last column</Button>}
          </div>
        </fieldset>
        <fieldset><legend>Structured predicates</legend>
          {Array.from({ length: predicateCount }, (_, index) => <div className="ml-native-actions" key={index}>
            <label>Predicate column {index + 1}<input name={`predicate-column-${index}`} required maxLength={128} /></label>
            <label>Operator {index + 1}<select name={`predicate-operator-${index}`}>{OPERATORS.map(operator => <option key={operator}>{operator}</option>)}</select></label>
            <label>Value {index + 1} (JSON scalar)<input name={`predicate-value-${index}`} maxLength={1024} /></label>
          </div>)}
          <div className="ml-native-actions">
            <Button type="button" size="sm" variant="secondary" disabled={predicateCount === 32} onClick={() => setPredicateCount(predicateCount + 1)}>Add predicate</Button>
            {predicateCount > 0 && <Button type="button" size="sm" variant="secondary" onClick={() => setPredicateCount(predicateCount - 1)}>Remove last predicate</Button>}
          </div>
        </fieldset>
      </>}
      <label className="ml-native-field">Allowed actor IDs (comma or whitespace separated)
        <textarea name="actors" required maxLength={33024} />
      </label>
      <fieldset><legend>Extraction limits</legend>
        {LIMITS.map(([key, label, initial, max]) => <label className="ml-native-field" key={key}>{label}
          <input type="number" required name={key} defaultValue={initial} min={key === "timeout_seconds" ? 0.01 : 1}
            max={max} step={key === "timeout_seconds" ? "any" : 1} />
        </label>)}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <Button type="submit" disabled={!ready}>Review registration</Button>
    </fieldset>
  </form>;
}
