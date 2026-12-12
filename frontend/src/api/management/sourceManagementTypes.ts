import type { components } from "../generated/management";

type Schema<Key extends string, Fallback> =
  Key extends keyof components["schemas"] ? components["schemas"][Key] : Fallback;

export type SourceProvider = "databricks-sql" | "oracle-sql" | "s3-object";
export type ExactProvider = Exclude<SourceProvider, "databricks-sql">;
export type NativeProvider = "oracle" | "s3";
export type CatalogProviders = Schema<"ProviderAvailability", {
  databricks: boolean; oracle: boolean; s3: boolean;
}>;
export type ObjectListing = Schema<"ObjectPageResponse", {
  prefixes: string[];
  objects: { key: string; size: number; last_modified: string | null; etag: string | null }[];
  next_cursor: string | null;
  version_discovery: "unavailable";
}>;
export type SourceLimits = Schema<"LimitsRequest", {
  max_bytes?: number; max_records?: number; max_line_bytes?: number; timeout_seconds?: number;
}>;
export type SourceRecord = Schema<"SourceResponse", {
  source_id: string; version: string; adapter_type: string; configuration_digest: string;
  configuration: Record<string, unknown>; limits: SourceLimits; allowed_actor_ids: string[];
  enabled: boolean; external_qualification?: "not_verified";
}>;
export type SourcePage = Schema<"SourcePage", {
  items: SourceRecord[]; limit: number; offset: number; next_offset: number;
}>;
export type SourceTemplate = Schema<"ApprovedTemplateResponse", {
  adapter_type: ExactProvider; connection_ref: string; template_ref: string;
  template_digest: string; external_qualification?: "not_verified";
}>;
export type SourceConnection = Schema<"ConnectionResponse", { connection_ref: string }>;
export type ColumnType = Schema<"ColumnRequest", {
  name: string; type: "boolean" | "integer" | "float" | "decimal" | "string" | "date" | "timestamp" | "binary";
}>["type"];
export type Predicate = Schema<"PredicateRequest", {
  column: string; operator: "eq" | "ge" | "gt" | "le" | "lt" | "is_null";
  value?: string | boolean | number | null;
}>;
interface RegisterBase {
  source_id: string; version: string; connection_ref: string;
  allowed_actor_ids: string[]; limits: SourceLimits;
}
export type SourceRegistration =
  | Schema<"SourceRegisterRequest", RegisterBase & {
    adapter_type?: "databricks-sql"; table: string[]; delta_version: number;
    projection: { name: string; type: ColumnType }[]; predicates?: Predicate[];
  }>
  | Schema<"OracleSourceRegisterRequest", RegisterBase & {
    adapter_type: "oracle-sql"; template_ref: string; expected_template_digest?: string | null;
  }>
  | Schema<"S3SourceRegisterRequest", RegisterBase & {
    adapter_type: "s3-object"; template_ref: string; expected_template_digest?: string | null;
  }>;
