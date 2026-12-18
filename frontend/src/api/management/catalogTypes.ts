import type { components } from "../generated/management";

type Schemas = components["schemas"];
type CatalogSchema<Key extends string, DisabledShape> =
  Key extends keyof Schemas ? Schemas[Key] : DisabledShape;

// Disabled runtimes omit these schemas entirely. The fallback only describes what the
// gated feature can render, and does not add routes or capabilities to the target bundle.
interface CatalogPage<Item> {
  items: Item[];
  limit: number;
  next_offset: number | null;
  has_more: boolean;
}

export type CatalogMetadataItem = CatalogSchema<"MetadataResponse", {
  name: string;
  table_type?: string | null;
  data_format?: string | null;
  native_type?: string | null;
  nullable?: boolean | null;
  ingestion_type?: string | null;
  supported?: boolean | null;
}>;

export type CatalogConnectionsResponse = CatalogSchema<"ConnectionsResponse", CatalogPage<string>>;
export type CatalogMetadataPageResponse = CatalogSchema<"MetadataPageResponse",
  CatalogPage<CatalogMetadataItem> & { version_discovery: "unavailable" }
>;

type Lookup<Item> = {
  status: "found" | "not_visible" | "inconclusive";
  item: Item | null;
  version_discovery: "unavailable";
};

export type DatabricksLookup = CatalogSchema<"TableLookupResponse",
  Lookup<CatalogMetadataItem> & { catalog: string; schema: string; table: string }
>;
export type OracleLookup = CatalogSchema<"OracleTableLookupResponse",
  Lookup<CatalogMetadataItem> & { owner: string; table: string }
>;
export type S3ObjectMetadata = CatalogSchema<"ObjectResponse", {
  key: string; size: number; last_modified: string | null; etag: string | null;
}>;
export type S3Lookup = CatalogSchema<"ObjectLookupResponse",
  Lookup<S3ObjectMetadata> & { bucket: string; key: string }
>;
export type S3Search = CatalogSchema<"ObjectSearchResponse", {
  prefixes: string[]; objects: S3ObjectMetadata[]; next_cursor: string | null;
  version_discovery: "unavailable"; limit: number; has_more: boolean;
}>;
export type DatabricksSearch = CatalogSchema<"TableSearchResponse", CatalogMetadataPageResponse>;
export type OracleSearch = CatalogSchema<"OracleTableSearchResponse", CatalogMetadataPageResponse>;
