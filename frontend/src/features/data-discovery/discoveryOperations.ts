import type {
  CatalogMetadataItem, CatalogMetadataPageResponse, S3ObjectMetadata,
} from "../../api/management/catalogTypes";
import type { RequestOptions } from "../../api/management/client";
import { isValidCatalogMetadataItemShape } from "../../api/management/resourceValidation";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import { DEFAULT_CATALOG_PAGE_LIMIT, isValidCatalogIdentifierName } from "./catalogExplorerDomain";
import { invalidMetadata, names } from "./useDiscoveryRead";

export const PROVIDER_LABELS = {
  databricks: "Databricks", oracle: "Oracle", s3: "S3 compatible",
};
export type ExplorerProvider = keyof typeof PROVIDER_LABELS;
export type ExplorerMode = "browse" | "find" | "verify";
export type ExplorerScope =
  | { provider: "databricks"; connection: string; catalog: string; schema: string }
  | { provider: "oracle"; connection: string; owner: string }
  | { provider: "s3"; connection: string; bucket: string; prefix: string };
export type ExplorerQuery = ExplorerScope & { kind: "find" | "verify"; value: string };
export type RelationalScope = Exclude<ExplorerScope, { provider: "s3" }>;
export type S3Scope = Extract<ExplorerScope, { provider: "s3" }>;
export type ExplorerResource =
  | (RelationalScope & { kind: "table"; item: CatalogMetadataItem })
  | (S3Scope & { kind: "object"; item: S3ObjectMetadata })
  | (S3Scope & { kind: "prefix"; key: string });

export type Position = number | string | null;
export interface ExplorerEvidence {
  status: "found" | "not_visible" | "inconclusive" | null;
  items: ExplorerResource[];
  more: boolean;
  next: Position;
}

export const oracleName = (value: string) => /^[A-Z][A-Z0-9_]{0,127}$/.test(value);
export const bucketName = (value: string) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value);
export const keyText = (value: string) => new TextEncoder().encode(value).length <= 1024 &&
  !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);

export function validQuery(query: ExplorerQuery): boolean {
  switch (query.provider) {
    case "databricks":
      return [query.catalog, query.schema, query.value].every(isValidCatalogIdentifierName);
    case "oracle":
      return [query.owner, query.value].every(oracleName);
    case "s3":
      return bucketName(query.bucket) && query.value.length > 0 && (
        query.kind === "verify" ? keyText(query.value) :
          (query.prefix === "" || query.prefix.endsWith("/")) &&
          !query.value.includes("/") && keyText(query.prefix + query.value)
      );
  }
}

export function scopeText(scope: ExplorerScope): string {
  switch (scope.provider) {
    case "databricks": return [scope.catalog, scope.schema].filter(Boolean).join(" / ");
    case "oracle": return scope.owner;
    case "s3": return scope.bucket ? `${scope.bucket} / ${scope.prefix || "(bucket root)"}` : "";
  }
}

export function resourceReference(resource: ExplorerResource): string {
  if (resource.kind === "prefix") return resource.key;
  if (resource.kind === "object") return resource.item.key;
  return resource.provider === "oracle" ? `${resource.owner}.${resource.item.name}` :
    `${resource.catalog}.${resource.schema}.${resource.item.name}`;
}

export function resourceIdentity(resource: ExplorerResource): string {
  if (resource.kind !== "table") return JSON.stringify([
    resource.provider, resource.connection, resource.kind, resource.bucket,
    resource.kind === "object" ? resource.item.key : resource.key,
  ]);
  const parent = resource.provider === "oracle" ? [resource.owner] : [resource.catalog, resource.schema];
  return JSON.stringify([resource.provider, resource.connection, resource.kind, ...parent, resource.item.name]);
}

export function validObject(item: S3ObjectMetadata): boolean {
  return !!item && typeof item.key === "string" && item.key.length > 0 && keyText(item.key) &&
    Number.isSafeInteger(item.size) && item.size >= 0 &&
    (item.etag === null || typeof item.etag === "string" && item.etag.length <= 1024) &&
    (item.last_modified === null || typeof item.last_modified === "string" &&
      item.last_modified.length <= 128 && Number.isFinite(Date.parse(item.last_modified)));
}

export function validateOffsetPage(
  data: CatalogMetadataPageResponse, limit: number, offset: number, validName: (name: string) => boolean,
) {
  if (!data || data.limit !== limit || data.version_discovery !== "unavailable" ||
    !Array.isArray(data.items) || data.items.length > limit || typeof data.has_more !== "boolean" ||
    data.next_offset !== (data.has_more && offset + limit <= 1_000_000 ? offset + limit : null) ||
    !data.items.every(item => isValidCatalogMetadataItemShape(item) && validName(item.name))) {
    invalidMetadata();
  }
  names(data.items.map(item => item.name), validName);
  return data;
}

function hasTableMetadata(item: CatalogMetadataItem): boolean {
  return typeof item.table_type === "string" && item.table_type.length > 0 &&
    item.table_type.length <= 128 &&
    (item.data_format == null || item.data_format.length <= 128);
}

export async function readExplorer(
  client: FrontendRuntime["managementClient"], query: ExplorerQuery,
  position: Position, options: RequestOptions,
): Promise<ExplorerEvidence> {
  const { connection, value } = query;
  if (query.kind === "verify") {
    let status: ExplorerEvidence["status"];
    let version: string;
    let items: ExplorerResource[] = [];
    if (query.provider === "s3") {
      const { bucket } = query;
      const data = (await client.verifyS3Object(connection, { bucket, key: value }, options)).data;
      if (!data || data.bucket !== bucket || data.key !== value) invalidMetadata();
      ({ status, version_discovery: version } = data);
      if (data.item !== null) {
        if (!validObject(data.item) || data.item.key !== value) invalidMetadata();
        items = [{ ...query, kind: "object", item: data.item }];
      }
    } else {
      const data = query.provider === "databricks"
        ? (await client.verifyCatalogTable(connection, {
          catalog: query.catalog, schema: query.schema, table: value,
        }, options)).data
        : (await client.verifyOracleTable(connection, { owner: query.owner, table: value }, options)).data;
      if (!data || data.table !== value || (query.provider === "databricks"
        ? !("catalog" in data) || data.catalog !== query.catalog || data.schema !== query.schema
        : !("owner" in data) || data.owner !== query.owner)) invalidMetadata();
      ({ status, version_discovery: version } = data);
      if (data.item !== null) {
        if (!isValidCatalogMetadataItemShape(data.item) || data.item.name !== value ||
            (query.provider === "databricks" && !hasTableMetadata(data.item))) invalidMetadata();
        items = [{ ...query, kind: "table", item: data.item }];
      }
    }
    if (version !== "unavailable" || (status !== "found" && status !== "not_visible" &&
      status !== "inconclusive") || (status === "found") !== (items.length === 1)) invalidMetadata();
    return { status, items, more: false, next: null };
  }

  if (query.provider === "s3") {
    const limit = 25;
    const cursor = typeof position === "string" ? position : null;
    const data = (await client.searchS3Objects(connection, {
      bucket: query.bucket, prefix: query.prefix, name_prefix: value, limit, cursor,
    }, options)).data;
    const child = (key: string) => key.startsWith(query.prefix + value) &&
      !key.slice(query.prefix.length).replace(/\/$/, "").includes("/");
    if (!data || data.version_discovery !== "unavailable" || data.limit !== limit ||
      !Array.isArray(data.prefixes) || !Array.isArray(data.objects) ||
      data.prefixes.length + data.objects.length > limit ||
      data.has_more !== (data.next_cursor !== null) ||
      (data.next_cursor !== null && (typeof data.next_cursor !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(data.next_cursor) || data.next_cursor === cursor)) ||
      !data.objects.every(item => validObject(item) && child(item.key))) invalidMetadata();
    names(data.prefixes, prefix => keyText(prefix) && child(prefix) && prefix.endsWith("/"));
    names(data.objects.map(item => item.key), child);
    return {
      status: null, more: data.has_more, next: data.next_cursor,
      items: [
        ...data.prefixes.map(key => ({ ...query, kind: "prefix" as const, key })),
        ...data.objects.map(item => ({ ...query, kind: "object" as const, item })),
      ],
    };
  }

  const offset = typeof position === "number" ? position : 0;
  const limit = query.provider === "databricks" ? DEFAULT_CATALOG_PAGE_LIMIT : 25;
  const data = validateOffsetPage(query.provider === "oracle"
    ? (await client.searchOracleTables(connection, { owner: query.owner, prefix: value, limit, offset }, options)).data
    : (await client.searchCatalogTables(connection, {
      catalog: query.catalog, schema: query.schema, prefix: value, limit, offset,
    }, options)).data,
  limit, offset, name => (query.provider === "oracle" ? oracleName(name) : isValidCatalogIdentifierName(name)) &&
    name.startsWith(value));
  if (query.provider === "databricks" && !data.items.every(hasTableMetadata)) invalidMetadata();
  return {
    status: null, more: data.has_more, next: data.next_offset,
    items: data.items.map(item => ({ ...query, kind: "table", item })),
  };
}
