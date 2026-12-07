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
