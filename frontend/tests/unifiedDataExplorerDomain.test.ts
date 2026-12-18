import { expect, it, vi } from "vitest";

import { defaultDiscoveryProvider } from "../src/features/data-discovery/CatalogExplorerPage";
import {
  readExplorer, resourceIdentity, resourceReference, validQuery, validateOffsetPage,
  type ExplorerQuery,
} from "../src/features/data-discovery/discoveryOperations";
import type { FrontendRuntime } from "../src/app/sessionRuntime";

const s3 = {
  provider: "s3", connection: "reader", bucket: "sample-data", prefix: "equipment/",
} as const;
const object = { key: "equipment/a %2F+é ", size: 14, etag: '"opaque"', last_modified: null };
const unavailable = "unavailable" as const;

it.each(Array.from({ length: 8 }, (_, bits) => [bits]))("selects a configured provider for flag set %s", bits => {
  const flags = { databricks: !!(bits & 4), oracle: !!(bits & 2), s3: !!(bits & 1) };
  const expected = [undefined, "s3", "oracle", "oracle", "databricks",
    "databricks", "databricks", "databricks"][bits];
  expect(defaultDiscoveryProvider(flags)).toBe(expected);
});

it("retains literal form identity and rejects only invalid provider-specific query shapes", () => {
  expect(validQuery({ ...s3, kind: "verify", value: "outside/a%2F+é " })).toBe(true);
  expect(validQuery({ ...s3, kind: "find", value: "a+b%2Fé " })).toBe(true);
  expect(validQuery({ ...s3, kind: "find", value: "a/b" })).toBe(false);
  expect(validQuery({ ...s3, kind: "find", value: "é".repeat(512) })).toBe(false);
  expect(validQuery({ ...s3, kind: "verify", value: "\u0000" })).toBe(false);
  expect(validQuery({ provider: "oracle", owner: "LAB", connection: "reader", kind: "find", value: "trace_" })).toBe(false);
  expect(validQuery({ provider: "oracle", owner: "LAB", connection: "reader", kind: "find", value: "TRACE_" })).toBe(true);
});

it.each([
  { offset: 0, next: 25, more: true },
  { offset: 1_000_000, next: null, more: true },
  { offset: 25, next: null, more: false },
])("interprets empty filtered offset evidence at $offset", ({ offset, next, more }) => {
  const page = { items: [], limit: 25, next_offset: next, has_more: more, version_discovery: unavailable };
  expect(validateOffsetPage(page, 25, offset, () => true)).toEqual(page);
  expect(() => validateOffsetPage({ ...page, next_offset: offset }, 25, offset, () => true)).toThrow();
});

it.each(["found", "not_visible", "inconclusive"] as const)("retains verified %s evidence and rejects a mismatched key", async status => {
  const query = { ...s3, kind: "verify", value: object.key } as const;
  const response = { status, bucket: query.bucket, key: query.value,
    version_discovery: unavailable, item: status === "found" ? object : null };
  const verify = vi.fn().mockResolvedValueOnce({ data: response }).mockResolvedValueOnce({
    data: { ...response, key: object.key.replace("%2F", "/") },
  });
  const client = { verifyS3Object: verify } as unknown as FrontendRuntime["managementClient"];
  const evidence = await readExplorer(client, query, null, {});
  expect(evidence.status).toBe(status);
  expect(evidence.items.map(resourceReference)).toEqual(status === "found" ? [object.key] : []);
  await expect(readExplorer(client, query, null, {})).rejects.toThrow("Invalid metadata response");
});

it("rejects S3 descendants, repeated continuations and contradictory exact metadata", async () => {
  const query = { ...s3, kind: "find", value: "a" } as const;
  const success = {
    limit: 25, version_discovery: unavailable, has_more: true, next_cursor: "A".repeat(43),
    objects: [], prefixes: [],
  };
  const search = vi.fn().mockResolvedValueOnce({ data: success }).mockResolvedValueOnce({ data: success })
    .mockResolvedValueOnce({ data: { ...success, objects: [{ ...object, key: "equipment/a/more" }] } });
  const client = { searchS3Objects: search } as unknown as FrontendRuntime["managementClient"];
  await expect(readExplorer(client, query, null, {})).resolves.toMatchObject({ more: true, next: success.next_cursor, items: [] });
  await expect(readExplorer(client, query, success.next_cursor, {})).rejects.toThrow();
  await expect(readExplorer(client, query, null, {})).rejects.toThrow();
});

it.each([
  { provider: "databricks", connection: "warehouse", catalog: "lab", schema: "fdc" },
  { provider: "oracle", connection: "reader", owner: "LAB" },
] as const)("validates parent and exact table identity for $provider", async scope => {
  const query: ExplorerQuery = { ...scope, kind: "verify", value: "TRACE_" };
  const lookup = {
    ...scope, table: query.value, status: "found",
    version_discovery: unavailable, item: { name: query.value, table_type: "MANAGED" },
  };
  const verify = vi.fn().mockResolvedValueOnce({ data: lookup }).mockResolvedValueOnce({
    data: { ...lookup, item: { name: "Different" } },
  });
  const client = { verifyCatalogTable: verify, verifyOracleTable: verify } as unknown as FrontendRuntime["managementClient"];
  const outcome = await readExplorer(client, query, null, {});
  expect(outcome.items.map(resourceReference)).toEqual([
    query.provider === "oracle" ? "LAB.TRACE_" : "lab.fdc.TRACE_",
  ]);
  await expect(readExplorer(client, query, null, {})).rejects.toThrow();
});

it("distinguishes complete provider-native identities independently of display and metadata", () => {
  const base = { ...s3, kind: "object", item: object } as const;
  expect(resourceIdentity({ ...base, item: { ...object, size: 999 } })).toBe(resourceIdentity(base));
  for (const changed of [
    { ...base, connection: "another-reader" },
    { ...base, bucket: "other-bucket" },
    { ...base, item: { ...object, key: object.key.trimEnd() } },
    { ...base, item: { ...object, key: object.key.replace("%2F", "/") } },
    { ...s3, kind: "prefix", key: object.key },
  ] as const) {
    expect(resourceIdentity(changed)).not.toBe(resourceIdentity(base));
  }
  const table = { provider: "databricks", connection: "warehouse", catalog: "one",
    schema: "two", kind: "table", item: { name: "TRACE" } } as const;
  expect(resourceIdentity({ ...table, catalog: "another" })).not.toBe(resourceIdentity(table));
  expect(resourceIdentity({ provider: "oracle", connection: table.connection, owner: "TWO",
    kind: "table", item: table.item })).not.toBe(resourceIdentity(table));
});
