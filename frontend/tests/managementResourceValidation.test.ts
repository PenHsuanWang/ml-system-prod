/**
 * Focused characterization and dependency-boundary tests for AH-PR05 (F03):
 * pure Management API resource validation extracted into `api/management/resourceValidation.ts`
 * and preserved `ManagementApiClient` facade + authorized transport contracts.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { DEFAULT_PUBLIC_SERVICES_CONFIG } from "../src/api/config";
import {
  DATASET_BUILD_STATES as CLIENT_DATASET_BUILD_STATES,
  ManagementApiClient,
  type CatalogMetadataPageResponse,
  type DatasetBuildJob,
  type IngestionJobMetadataResponse,
  type RawSnapshotMetadataResponse,
  type TrainingJobDetailResponse,
} from "../src/api/management/client";
import {
  DATASET_BUILD_STATES,
  validateCatalogMetadataPage,
  validateDatasetBuildJob,
  validateIngestionJobResponse,
  validateRawSnapshotResponse,
  validateTrainingJob,
} from "../src/api/management/resourceValidation";
import { TransportError, type JsonResponse } from "../src/api/transport/httpClient";
import { UrlResolutionError } from "../src/api/transport/urlResolver";
import { SessionManager } from "../src/shared/auth/sessionManager";

const ORIGIN = "http://127.0.0.1:8080";
const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(TESTS_DIR, "../src");

function makeJsonResponse<T>(
  data: T,
  status = 200,
  requestId = "req-val-1",
  contentType = "application/json",
): JsonResponse<T> {
  return {
    data,
    status,
    requestId,
    contentType,
  };
}

function validIngestionJob(
  overrides: Partial<IngestionJobMetadataResponse> = {},
): IngestionJobMetadataResponse {
  return {
    job_id: "job-ing-1",
    state: "QUEUED",
    revision: 1,
    source_id: "src-fdc",
    source_version: "v1",
    attempt_id: null,
    attempt_count: 0,
    snapshot_id: "snap-ing-1",
    created_at: 1768435200,
    deadline: 1768435800,
    cancel_requested: false,
    error_code: null,
    status_url: "/mgmt/api/v1/ingestion/jobs/job-ing-1",
    result_url: "/mgmt/api/v1/ingestion/jobs/job-ing-1/result",
    ...overrides,
  };
}

function validRawSnapshot(
  overrides: Partial<RawSnapshotMetadataResponse> = {},
): RawSnapshotMetadataResponse {
  return {
    snapshot_id: "snap-pub-1",
    job_id: "job-ing-1",
    source_id: "src-fdc",
    source_version: "v1",
    source_configuration_digest: "a".repeat(64),
    content_digest: "b".repeat(64),
    manifest_digest: "c".repeat(64),
    data_format: "jsonl",
    schema_version: "raw-json-object-v1",
    size_bytes: 512,
    record_count: 10,
    created_at: 1768435260,
    source_revision: "rev-1",
    ...overrides,
  };
}

function validDatasetBuildJob(overrides: Partial<DatasetBuildJob> = {}): DatasetBuildJob {
  return {
    job_id: "build-1",
    dataset_id: "ds-ebm",
    version: "v1",
    state: "QUEUED",
    spec_digest: "d".repeat(64),
    attempt_count: 0,
    error_code: null,
    created_at: 1768435200,
    updated_at: 1768435200,
    deadline: 1768435800,
    status_url: "/mgmt/api/v1/datasets/build-jobs/build-1",
    result_url: "/mgmt/api/v1/datasets/build-jobs/build-1/result",
    ...overrides,
  };
}

function validTrainingJob(
  overrides: Partial<TrainingJobDetailResponse> = {},
): TrainingJobDetailResponse {
  return {
    job_id: "train-1",
    state: "QUEUED",
    phase: "QUEUED",
    revision: 0,
    attempt_id: "att-1",
    created_at: 1768435200,
    error_code: null,
    model_binding_id: null,
    retry_of_job_id: null,
    status_url: "/mgmt/api/v1/training/jobs/train-1",
    ...overrides,
  };
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`Unable to resolve local import '${specifier}' from '${fromFile}'`);
}

function extractImports(filePath: string): {
  readonly local: readonly string[];
  readonly external: readonly string[];
} {
  const sourceText = fs.readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const local: string[] = [];
  const external: string[] = [];

  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const resolved = resolveLocalModule(filePath, node.moduleSpecifier.text);
      if (resolved === null) {
        external.push(node.moduleSpecifier.text);
      } else {
        local.push(path.relative(SRC_ROOT, resolved).split(path.sep).join("/"));
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { local, external };
}

describe("AH-PR05 (F03): Management API resource validation boundaries and contracts", () => {
  it("keeps resourceValidation.ts free of circular client imports, transport/session state, app/, features/, and React", () => {
    const validatorFile = path.resolve(SRC_ROOT, "api/management/resourceValidation.ts");
    const visited = new Set<string>();
    const externals = new Set<string>();

    const walk = (absPath: string) => {
      const rel = path.relative(SRC_ROOT, absPath).split(path.sep).join("/");
      if (visited.has(rel)) return;
      visited.add(rel);
      const { local, external } = extractImports(absPath);
      for (const pkg of external) externals.add(pkg);
      for (const dep of local) walk(path.resolve(SRC_ROOT, dep));
    };

    walk(validatorFile);
    visited.delete("api/management/resourceValidation.ts");
    const deps = [...visited].sort();

    expect(deps).not.toContain("api/management/client.ts");
    expect(deps.some((d) => d.startsWith("app/") || d.startsWith("features/"))).toBe(false);
    expect(deps.some((d) => d.startsWith("shared/auth/") || d.startsWith("shared/ui/"))).toBe(false);
    expect([...externals].some((pkg) => pkg === "react" || pkg.startsWith("react/"))).toBe(false);
    expect(CLIENT_DATASET_BUILD_STATES).toBe(DATASET_BUILD_STATES);
  });

  it("validates Catalog metadata pages and preserves INVALID_CATALOG_METADATA_RESPONSE metadata", () => {
    const valid = makeJsonResponse<CatalogMetadataPageResponse>({
      items: [],
      limit: 50,
      has_more: false,
      next_offset: null,
      version_discovery: "unavailable",
    });
    expect(validateCatalogMetadataPage(valid)).toBe(valid);

    for (const badData of [
      null,
      { items: "not-an-array", version_discovery: "unavailable" },
      { items: [], version_discovery: "available" },
    ]) {
      expect(() =>
        validateCatalogMetadataPage(
          makeJsonResponse(badData as unknown as CatalogMetadataPageResponse, 200, "req-cat-bad"),
        ),
      ).toThrowError(TransportError);

      try {
        validateCatalogMetadataPage(
          makeJsonResponse(badData as unknown as CatalogMetadataPageResponse, 200, "req-cat-bad"),
        );
      } catch (err) {
        expect(err).toBeInstanceOf(TransportError);
        expect(err).toMatchObject({
          kind: "invalid_response",
          status: 200,
          requestId: "req-cat-bad",
          contentType: "application/json",
          errorCode: "INVALID_CATALOG_METADATA_RESPONSE",
        });
      }
    }
  });

  it("validates Ingestion job responses, identity expectations, and trusted operation URLs", () => {
    const valid = validateIngestionJobResponse(
      makeJsonResponse(validIngestionJob(), 202, "req-ing-ok"),
      DEFAULT_PUBLIC_SERVICES_CONFIG,
      ORIGIN,
      { expectedJobId: "job-ing-1", expectedSourceId: "src-fdc", expectedSourceVersion: "v1" },
    );
    expect(valid.data.status_url).toBe("/mgmt/api/v1/ingestion/jobs/job-ing-1");
    expect(valid.data.result_url).toBe("/mgmt/api/v1/ingestion/jobs/job-ing-1/result");

    const invalidShapes: Array<Record<string, unknown>> = [
      { ...validIngestionJob(), state: "UNKNOWN_STATE" },
      { ...validIngestionJob(), revision: -1 },
      { ...validIngestionJob(), revision: 1.5 },
      { ...validIngestionJob(), attempt_count: -1 },
      { ...validIngestionJob(), cancel_requested: "false" },
      { ...validIngestionJob(), snapshot_id: "" },
    ];
    for (const bad of invalidShapes) {
      let caught: unknown = null;
      try {
        validateIngestionJobResponse(
          makeJsonResponse(bad as unknown as IngestionJobMetadataResponse, 200, "req-ing-shape"),
          DEFAULT_PUBLIC_SERVICES_CONFIG,
          ORIGIN,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TransportError);
      expect(caught).toMatchObject({
        kind: "invalid_response",
        status: 200,
        requestId: "req-ing-shape",
        errorCode: "INVALID_INGESTION_JOB_RESPONSE",
      });
    }

    let jobMismatch: unknown = null;
    try {
      validateIngestionJobResponse(
        makeJsonResponse(validIngestionJob(), 200, "req-ing-id"),
        DEFAULT_PUBLIC_SERVICES_CONFIG,
        ORIGIN,
        { expectedJobId: "job-other" },
      );
    } catch (err) {
      jobMismatch = err;
    }
    expect(jobMismatch).toMatchObject({
      kind: "invalid_response",
      status: 200,
      requestId: "req-ing-id",
      errorCode: "JOB_IDENTITY_MISMATCH",
    });

    let sourceMismatch: unknown = null;
    try {
      validateIngestionJobResponse(
        makeJsonResponse(validIngestionJob({ source_version: "v2" }), 202, "req-ing-src"),
        DEFAULT_PUBLIC_SERVICES_CONFIG,
        ORIGIN,
        { expectedSourceId: "src-fdc", expectedSourceVersion: "v1" },
      );
    } catch (err) {
      sourceMismatch = err;
    }
    expect(sourceMismatch).toMatchObject({
      kind: "invalid_response",
      status: 202,
      requestId: "req-ing-src",
      errorCode: "ADMITTED_SOURCE_MISMATCH",
    });

    let badUrl: unknown = null;
    try {
      validateIngestionJobResponse(
        makeJsonResponse(
          validIngestionJob({ result_url: "/mgmt/api/v1/ingestion/jobs/other/result" }),
          202,
          "req-ing-url",
        ),
        DEFAULT_PUBLIC_SERVICES_CONFIG,
        ORIGIN,
      );
    } catch (err) {
      badUrl = err;
    }
    expect(badUrl).toBeInstanceOf(TransportError);
    expect(badUrl).toMatchObject({
      kind: "invalid_response",
      status: 202,
      requestId: "req-ing-url",
    });
  });

  it("validates Raw snapshot responses, identifiers, all three SHA-256 digests, and identity expectations", () => {
    const valid = makeJsonResponse(validRawSnapshot(), 200, "req-snap-ok");
    expect(
      validateRawSnapshotResponse(valid, {
        expectedJobId: "job-ing-1",
        expectedSnapshotId: "snap-pub-1",
        expectedSourceId: "src-fdc",
        expectedSourceVersion: "v1",
      }),
    ).toBe(valid);

    const expectSnapError = (
      data: RawSnapshotMetadataResponse,
      expected: Parameters<typeof validateRawSnapshotResponse>[1],
      errorCode: string,
    ) => {
      let caught: unknown = null;
      try {
        validateRawSnapshotResponse(makeJsonResponse(data, 200, "req-snap-err"), expected);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TransportError);
      expect(caught).toMatchObject({
        kind: "invalid_response",
        status: 200,
        requestId: "req-snap-err",
        errorCode,
      });
    };

    expectSnapError(validRawSnapshot({ size_bytes: -1 }), {}, "INVALID_SNAPSHOT_RESPONSE");
    expectSnapError(validRawSnapshot({ record_count: 1.5 }), {}, "INVALID_SNAPSHOT_RESPONSE");
    expectSnapError(validRawSnapshot({ snapshot_id: "../escape" }), {}, "INVALID_SNAPSHOT_IDENTIFIER");
    expectSnapError(validRawSnapshot({ manifest_digest: "A".repeat(64) }), {}, "MALFORMED_SNAPSHOT_DIGEST");
    expectSnapError(validRawSnapshot({ content_digest: "short" }), {}, "MALFORMED_SNAPSHOT_DIGEST");
    expectSnapError(
      validRawSnapshot({ source_configuration_digest: "z".repeat(64) }),
      {},
      "MALFORMED_SNAPSHOT_DIGEST",
    );
    expectSnapError(validRawSnapshot(), { expectedJobId: "other-job" }, "SNAPSHOT_JOB_MISMATCH");
    expectSnapError(
      validRawSnapshot(),
      { expectedSnapshotId: "other-snap" },
      "SNAPSHOT_IDENTITY_MISMATCH",
    );
    expectSnapError(
      validRawSnapshot(),
      { expectedSourceId: "src-fdc", expectedSourceVersion: "v2" },
      "SNAPSHOT_SOURCE_MISMATCH",
    );
  });

  it("validates Dataset build jobs and Training jobs with exact error-code and URL trust preservation", () => {
    const okBuild = makeJsonResponse(validDatasetBuildJob(), 202, "req-build-ok");
    expect(
      validateDatasetBuildJob(okBuild, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN, {
        job_id: "build-1",
        dataset_id: "ds-ebm",
        version: "v1",
      }),
    ).toBe(okBuild);

    for (const badBuild of [
      validDatasetBuildJob({ status_url: "/mgmt/api/v1/datasets/build-jobs/other" }),
      validDatasetBuildJob({ result_url: "https://evil.example/mgmt/api/v1/datasets/build-jobs/build-1/result" }),
      validDatasetBuildJob({ spec_digest: "not-a-digest" }),
      validDatasetBuildJob({ error_code: "lowercase_bad" }),
      validDatasetBuildJob({ attempt_count: -1 }),
      validDatasetBuildJob({ deadline: Number.NaN }),
    ]) {
      let caught: unknown = null;
      try {
        validateDatasetBuildJob(
          makeJsonResponse(badBuild, 200, "req-build-bad"),
          DEFAULT_PUBLIC_SERVICES_CONFIG,
          ORIGIN,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TransportError);
      expect(caught).toMatchObject({
        kind: "invalid_response",
        status: 200,
        requestId: "req-build-bad",
        errorCode: "INVALID_RESPONSE",
      });
    }

    const okTraining = validateTrainingJob(
      makeJsonResponse(validTrainingJob(), 202, "req-train-ok"),
      DEFAULT_PUBLIC_SERVICES_CONFIG,
      ORIGIN,
      "train-1",
      true,
    );
    expect(okTraining.data.status_url).toBe("/mgmt/api/v1/training/jobs/train-1");

    let trainMismatch: unknown = null;
    try {
      validateTrainingJob(
        makeJsonResponse(validTrainingJob(), 200, "req-train-id"),
        DEFAULT_PUBLIC_SERVICES_CONFIG,
        ORIGIN,
        "train-other",
      );
    } catch (err) {
      trainMismatch = err;
    }
    expect(trainMismatch).toMatchObject({
      kind: "invalid_response",
      status: 200,
      requestId: "req-train-id",
      errorCode: "JOB_IDENTITY_MISMATCH",
    });

    for (const badTraining of [
      validTrainingJob({ state: "UNKNOWN" as TrainingJobDetailResponse["state"] }),
      validTrainingJob({ revision: -1 }),
      validTrainingJob({ status_url: "/mgmt/api/v1/training/jobs/train-1/cancel" }),
    ]) {
      let caught: unknown = null;
      try {
        validateTrainingJob(
          makeJsonResponse(badTraining, 202, "req-train-bad"),
          DEFAULT_PUBLIC_SERVICES_CONFIG,
          ORIGIN,
          undefined,
          true,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TransportError);
      expect(caught).toMatchObject({
        kind: "invalid_response",
        status: 202,
        requestId: "req-train-bad",
        errorCode: "INVALID_RESPONSE",
      });
    }
  });

  it("preserves ManagementApiClient authorized transport ownership (NOT_AUTHENTICATED, INVALID_IDEMPOTENCY_KEY, SESSION_SUPERSEDED)", async () => {
    let fetchCalls = 0;
    const unauthedClient = new ManagementApiClient({
      origin: ORIGIN,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      },
    });
    await expect(unauthedClient.listDatasets()).rejects.toMatchObject({
      kind: "http_error",
      status: 401,
      errorCode: "NOT_AUTHENTICATED",
    });
    await expect(
      unauthedClient.submitIngestionJob(
        { source_id: "src-fdc", source_version: "v1" },
        "invalid key with spaces",
      ),
    ).rejects.toBeInstanceOf(UrlResolutionError);
    expect(fetchCalls).toBe(0);

    // Session supersession after response body completes still rejects with SESSION_SUPERSEDED
    let sessionRef!: SessionManager;
    const sessionFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/identity/login")) {
        return new Response(
          JSON.stringify({ access_token: "tok-sup-1", token_type: "bearer", expires_in: 900 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/identity/me")) {
        return new Response(
          JSON.stringify({
            user_id: "u1",
            tenant_id: "t1",
            username: "alice",
            permissions: ["ml.dataset.read"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/identity/logout")) {
        return new Response(null, { status: 204 });
      }
      const res = new Response(JSON.stringify({ items: [], limit: 20, offset: 0, next_offset: null }), {
        status: 200,
        headers: { "Content-Type": "application/json", "X-Request-ID": "req-superseded" },
      });
      const origText = res.text.bind(res);
      res.text = () => {
        const textPromise = origText();
        // Trigger logout in the next microtask right after body text resolves,
        // simulating session teardown in the window before authorizedRequest resumes.
        void textPromise.then(() => {
          queueMicrotask(() => {
            void sessionRef.logout();
          });
        });
        return textPromise;
      };
      return res;
    };

    const session = new SessionManager({
      origin: ORIGIN,
      fetchImpl: sessionFetch,
      requireDiscoveredIdentity: false,
    });
    sessionRef = session;
    try {
      await session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password" });
      const client = new ManagementApiClient({
        origin: ORIGIN,
        sessionManager: session,
        fetchImpl: sessionFetch,
      });
      // Pre-aborted caller AbortSignal cancels before network dispatch
      const callerAbort = new AbortController();
      callerAbort.abort();
      await expect(client.listDatasets({}, { signal: callerAbort.signal })).rejects.toMatchObject({
        kind: "aborted",
      });

      // Late response after session teardown is fenced with SESSION_SUPERSEDED
      await expect(client.listDatasets()).rejects.toMatchObject({
        kind: "aborted",
        errorCode: "SESSION_SUPERSEDED",
        requestId: "req-superseded",
      });
    } finally {
      session.dispose();
    }
  });
});
