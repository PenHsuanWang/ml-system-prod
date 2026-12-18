/**
 * FE-PR07 Data Discovery & Ingestion: Route guards, returnTo, pagination, domain rules,
 * polling policy, snapshot handoff, and ManagementApiClient contract tests
 * (B2-V01..V04, V09..V10, V12..V14, V21..V22, V26, V30, V34).
 */

import { describe, expect, it, vi } from "vitest";

import { ManagementApiClient } from "../src/api/management/client";
import {
  assertValidCatalogIdentifier,
  assertValidResourceIdentifier,
  resolveTrustedIngestionJobResultUrl,
  resolveTrustedIngestionJobStatusUrl,
  UrlResolutionError,
} from "../src/api/transport/urlResolver";
import { normalizeApiFailure } from "../src/shared/errors/apiFailure";
import {
  canNavigateSidebarRoute,
  evaluateRouteAccess,
  type DualCapabilityState,
} from "../src/app/routeGuard";
import {
  buildBreadcrumbs,
  IMPLEMENTED_ROUTES,
  matchApplicationRoute,
  PLANNED_FEATURE_ROUTES,
} from "../src/app/routeRegistry";
import {
  canRequestIngestionCancel,
  evaluateIngestionPollDecision,
  extractApprovedSourceLimits,
  generateIngestionIdempotencyKey,
  isNonterminalIngestionJobState,
  isTerminalIngestionJobState,
  parseUtcTimeWindow,
  validateIngestionSubmitDraft,
} from "../src/features/ingestion/ingestionDomain";
import { getIngestionRecoveryStore } from "../src/features/ingestion/ingestionRecoveryStore";
import { createIdempotentSubmissionIntent } from "../src/shared/retry/retryPolicy";
import {
  buildPublishedSnapshotHandoff,
  serializeSnapshotReferenceJson,
} from "../src/features/snapshots/snapshotHandoff";
import { validateReturnTo } from "../src/shared/auth/returnTo";
import { SessionManager, type SessionSnapshot } from "../src/shared/auth/sessionManager";
import type { CapabilityLoadState } from "../src/shared/capabilities/capabilities";
import type { ApiFailure } from "../src/shared/errors/apiFailure";
import {
  interpretFilteredOffsetPage,
  interpretMetadataPage,
  PaginationContractError,
} from "../src/shared/pagination/pagination";

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200, requestId = "req-b2-1"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function makeCap(id: string, service: "management" | "prediction", method: "GET" | "POST" = "GET") {
  const prefix = service === "management" ? "/mgmt" : "/gateway";
  return {
    id,
    method,
    url: `${prefix}/api/v1/${id}`,
    description: `${id} entry point`,
    known: true,
    exposedInProxy: true,
  } as const;
}

function makeFailure(status: number | null, retryAfterSeconds: number | null = null): ApiFailure {
  return {
    service: "management",
    status,
    code: status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : "DEPENDENCY_UNAVAILABLE",
    message: "Synthetic error",
    requestId: "req-err-1",
    retryable: status === 503 || status === 429,
    retryAfterSeconds,
    outcome: status === 503 || status === 429 ? "unavailable" : "rejected",
    isCursorError: false,
    causeKind: "http_error",
  };
}

async function createAuthedClient(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): Promise<{ readonly client: ManagementApiClient; readonly sessionManager: SessionManager }> {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/platform/info")) {
      return jsonRes({
        service: "management",
        version: "1.0.0",
        swagger_url: "/mgmt/docs",
        redoc_url: "/mgmt/redoc",
        openapi_url: "/mgmt/openapi.json",
        capabilities_url: "/mgmt/api/v1/platform/capabilities",
        identity: {
          login_url: "/mgmt/api/v1/identity/login",
          me_url: "/mgmt/api/v1/identity/me",
          logout_url: "/mgmt/api/v1/identity/logout",
        },
      });
    }
    if (url.endsWith("/identity/login")) {
      return jsonRes({ access_token: "tok-b2-test", token_type: "bearer", expires_in: 3600 });
    }
    if (url.endsWith("/identity/me")) {
      return jsonRes({
        user_id: "u-b2-1",
        tenant_id: "tenant-ebm",
        username: "producer",
        permissions: ["ml.ingest", "ml.catalog.read", "ml.ingestion.cancel"],
      });
    }
    if (url.endsWith("/identity/logout")) {
      return new Response(null, { status: 204 });
    }
    return handler(url, init);
  };

  const sessionManager = new SessionManager({
    origin: ORIGIN,
    fetchImpl,
    requireDiscoveredIdentity: false,
  });
  await sessionManager.login({
    tenant_id: "tenant-ebm",
    username: "producer",
    password: "synthetic-password",
  });
  const client = new ManagementApiClient({ origin: ORIGIN, sessionManager, fetchImpl });
  return { client, sessionManager };
}

describe("B2-V01..V04 & V34: FE-PR07 route promotion, capability guards, and safe deep links", () => {
  it("promotes all FE-PR07 Data Engineering routes with corrected /studio/sources ingestion-submit capability and strict param matching", () => {
    const expectedIds = [
      "studio-catalog",
      "studio-sources",
      "studio-ingestion-jobs",
      "studio-ingestion-job-detail",
      "studio-snapshots",
      "studio-snapshot-detail",
    ];
    for (const id of expectedIds) {
      expect(IMPLEMENTED_ROUTES.some((r) => r.id === id)).toBe(true);
    }
    // None of the promoted FE-PR07 routes remain in PLANNED_FEATURE_ROUTES
    for (const planned of PLANNED_FEATURE_ROUTES) {
      expect(planned.targetWorkPackage).not.toBe("FE-PR07");
    }

    // /studio/sources MUST require ingestion-submit (NOT source-management)
    const sourcesRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-sources")!;
    expect(sourcesRoute.requiredCapabilities).toEqual([
      { service: "management", anyOf: ["ingestion-submit"], optionalProfile: true },
    ]);

    // Parameterized detail routes validate IDs strictly and produce accurate breadcrumbs
    const jobMatch = matchApplicationRoute("/studio/ingestion/jobs/job-c2-001");
    expect(jobMatch.kind).toBe("implemented");
    if (jobMatch.kind === "implemented") {
      expect(jobMatch.route.id).toBe("studio-ingestion-job-detail");
      expect(jobMatch.params["jobId"]).toBe("job-c2-001");
      expect(buildBreadcrumbs(jobMatch).map((b) => b.label)).toEqual([
        "Management Studio",
        "Ingestion Jobs",
        "job-c2-001",
      ]);
    }

    const snapMatch = matchApplicationRoute("/studio/snapshots/snap-c2-001");
    expect(snapMatch.kind).toBe("implemented");
    if (snapMatch.kind === "implemented") {
      expect(snapMatch.route.id).toBe("studio-snapshot-detail");
      expect(snapMatch.params["snapshotId"]).toBe("snap-c2-001");
      expect(buildBreadcrumbs(snapMatch).map((b) => b.label)).toEqual([
        "Management Studio",
        "Raw Snapshots",
        "snap-c2-001",
      ]);
    }

    // Invalid route segments fail closed
    expect(matchApplicationRoute("/studio/ingestion/jobs/..").kind).toBe("not_found");
    expect(matchApplicationRoute("/studio/snapshots/bad$id").kind).toBe("not_found");

    // Safe returnTo allowlists FE-PR07 routes and rejects unsafe/planned routes
    for (const safe of [
      "/studio/catalog",
      "/studio/sources",
      "/studio/ingestion/jobs",
      "/studio/ingestion/jobs/job-c2-001",
      "/studio/snapshots",
      "/studio/snapshots/snap-c2-001",
      "/studio/sources?source=c2-fdc&version=v1",
    ]) {
      expect(validateReturnTo(safe, undefined, ORIGIN)).toBe(safe);
    }
    expect(validateReturnTo("/studio/datasets", undefined, ORIGIN)).toBe("/studio/datasets");
    expect(validateReturnTo("/studio/sources?token=secret", undefined, ORIGIN)).toBeNull();
  });

  it("enforces distinct catalog-only (V01), ingestion-only (V02), prediction-only (V03), and missing optional profile (V04) guards", () => {
    const catalogRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-catalog")!;
    const sourcesRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-sources")!;
    const jobsRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-ingestion-jobs")!;
    const snapshotsRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-snapshots")!;
    const emptyCap: CapabilityLoadState = { status: "empty", items: [], requestId: "r-e" };

    // B2-V01: Catalog-only user
    const catalogOnly: DualCapabilityState = {
      management: { status: "available", items: [makeCap("catalog", "management")], requestId: "r-1" },
      prediction: emptyCap,
    };
    expect(evaluateRouteAccess(catalogRoute, catalogOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(sourcesRoute, catalogOnly).decision).toBe("forbidden");
    expect(evaluateRouteAccess(jobsRoute, catalogOnly).decision).toBe("forbidden");
    expect(evaluateRouteAccess(snapshotsRoute, catalogOnly).decision).toBe("forbidden");

    // B2-V02: Ingestion-only user (has ingestion-submit + snapshot-read, NO catalog and NO source-management)
    const ingestionOnly: DualCapabilityState = {
      management: {
        status: "available",
        items: [makeCap("ingestion-submit", "management"), makeCap("snapshot-read", "management")],
        requestId: "r-2",
      },
      prediction: emptyCap,
    };
    expect(evaluateRouteAccess(sourcesRoute, ingestionOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(jobsRoute, ingestionOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(snapshotsRoute, ingestionOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(catalogRoute, ingestionOnly).decision).toBe("forbidden");
    expect(canNavigateSidebarRoute(sourcesRoute, ingestionOnly)).toBe(true);
    expect(canNavigateSidebarRoute(catalogRoute, ingestionOnly)).toBe(false);

    // B2-V03: Prediction-only user cannot access any Studio Data Engineering route
    const predictionOnly: DualCapabilityState = {
      management: emptyCap,
      prediction: {
        status: "available",
        items: [makeCap("prediction-discovery", "prediction"), makeCap("prediction", "prediction", "POST")],
        requestId: "r-3",
      },
    };
    for (const r of [catalogRoute, sourcesRoute, jobsRoute, snapshotsRoute]) {
      expect(evaluateRouteAccess(r, predictionOnly).decision).toBe("forbidden");
    }

    // B2-V04: Optional profile unsupported/unavailable reports unavailable with optionalProfile=true
    const optionalUnavailable: DualCapabilityState = {
      management: { status: "unsupported", failure: makeFailure(404) },
      prediction: emptyCap,
    };
    const decision = evaluateRouteAccess(catalogRoute, optionalUnavailable);
    expect(decision.decision).toBe("unavailable");
    if (decision.decision === "unavailable") {
      expect(decision.optionalProfile).toBe(true);
    }
  });
});

describe("B2-V09..V10, V12..V14, V21..V22, V26, V30: Pagination, limits, polling, cancel permission, and handoff", () => {
  it("preserves continuation on filtered empty page (V09) and fails closed on invalid pagination (V10)", () => {
    const emptyWithMore = interpretFilteredOffsetPage(
      { items: [], limit: 50, next_offset: 50, has_more: true },
      0,
    );
    expect(emptyWithMore.items).toEqual([]);
    expect(emptyWithMore.continuation).toEqual({ kind: "offset", nextOffset: 50 });

    expect(() =>
      interpretFilteredOffsetPage(
        { items: [], limit: 50, next_offset: 0, has_more: true },
        0,
      ),
    ).toThrow(PaginationContractError);

    expect(() =>
      interpretMetadataPage(
        { items: [], limit: 25, offset: 0, next_offset: 0 },
        0,
      ),
    ).toThrow(PaginationContractError);
  });

  it("extracts approved limits (V12), allows valid narrowed requests (V13), and blocks enlarged/invalid limits (V14)", () => {
    const source = {
      source_id: "c2-fdc",
      version: "v1",
      limits: {
        max_bytes: 16_777_216,
        max_records: 100_000,
        max_line_bytes: 1_048_576,
        timeout_seconds: 30,
      },
    };
    expect(extractApprovedSourceLimits(source)).toEqual({
      max_bytes: 16_777_216,
      max_records: 100_000,
      max_line_bytes: 1_048_576,
      timeout_seconds: 30,
    });

    // Omitting limits defers to approved source budget
    const defaultValid = validateIngestionSubmitDraft(source, {
      maxBytes: "",
      maxRecords: "",
      timeoutSeconds: "",
    });
    expect(defaultValid.valid).toBe(true);
    if (defaultValid.valid) {
      expect(defaultValid.payload).toEqual({ source_id: "c2-fdc", source_version: "v1" });
    }

    // Valid narrowed request
    const narrowedValid = validateIngestionSubmitDraft(source, {
      maxBytes: "1048576",
      maxRecords: "500",
      timeoutSeconds: "15.5",
    });
    expect(narrowedValid.valid).toBe(true);
    if (narrowedValid.valid) {
      expect(narrowedValid.payload).toEqual({
        source_id: "c2-fdc",
        source_version: "v1",
        max_bytes: 1_048_576,
        max_records: 500,
        timeout_seconds: 15.5,
      });
    }

    // Enlarged or invalid limits blocked
    const enlarged = validateIngestionSubmitDraft(source, {
      maxBytes: "20000000",
      maxRecords: "200000",
      timeoutSeconds: "60",
    });
    expect(enlarged.valid).toBe(false);
    if (!enlarged.valid) {
      expect(enlarged.errors.maxBytes).toContain("cannot exceed approved source budget");
      expect(enlarged.errors.maxRecords).toContain("cannot exceed approved source budget");
      expect(enlarged.errors.timeoutSeconds).toContain("cannot exceed approved source budget");
    }

    const nonInteger = validateIngestionSubmitDraft(source, {
      maxBytes: "10.5",
      maxRecords: "0",
      timeoutSeconds: "0",
    });
    expect(nonInteger.valid).toBe(false);

    // UTC time window validation
    expect(parseUtcTimeWindow("2026-01-15T00:00:00Z", "2026-01-16T00:00:00Z").valid).toBe(true);
    expect(parseUtcTimeWindow("2026-01-16T00:00:00Z", "2026-01-15T00:00:00Z").valid).toBe(false);

    // Generated Idempotency-Key satisfies visible ASCII 1-128 constraint (including non-randomUUID fallback)
    const key = generateIngestionIdempotencyKey();
    expect(key).toMatch(/^[\x21-\x7e]{1,128}$/);

    const origCrypto = globalThis.crypto;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_768_435_200_000);
    const randSpy = vi.spyOn(Math, "random").mockReturnValue(0.123456789);
    Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
    try {
      const fallbackA = generateIngestionIdempotencyKey();
      const fallbackB = generateIngestionIdempotencyKey();
      expect(fallbackA).toMatch(/^[\x21-\x7e]{1,128}$/);
      expect(fallbackB).toMatch(/^[\x21-\x7e]{1,128}$/);
      expect(fallbackA).not.toBe(fallbackB);
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: origCrypto, configurable: true });
      nowSpy.mockRestore();
      randSpy.mockRestore();
    }
  });

  it("evaluates bounded ingestion polling across non-terminal/terminal states (V21, V22, V26) and cancel permissions", () => {
    for (const nonTerm of [
      "QUEUED",
      "ACQUIRING",
      "VALIDATING",
      "PUBLISHING",
      "RETRY_WAIT",
      "NEEDS_RECONCILIATION",
    ]) {
      expect(isNonterminalIngestionJobState(nonTerm)).toBe(true);
      expect(isTerminalIngestionJobState(nonTerm)).toBe(false);
      const decision = evaluateIngestionPollDecision({
        observing: true,
        sessionActive: true,
        latestState: nonTerm,
        latestFailure: null,
        elapsedObservationMs: 1_000,
      });
      expect(decision).toEqual({ continuePolling: true, nextDelayMs: 1_500 });
    }

    for (const term of ["PUBLISHED", "FAILED", "CANCELLED"]) {
      expect(isTerminalIngestionJobState(term)).toBe(true);
      expect(
        evaluateIngestionPollDecision({
          observing: true,
          sessionActive: true,
          latestState: term,
          latestFailure: null,
          elapsedObservationMs: 1_000,
        }),
      ).toEqual({ continuePolling: false, reason: "terminal_state" });
    }

    // Stops on Retry-After exceeding remaining budget, 403, 404, user stop, session end
    expect(
      evaluateIngestionPollDecision({
        observing: true,
        sessionActive: true,
        latestState: "ACQUIRING",
        latestFailure: makeFailure(429, 30),
        elapsedObservationMs: 100_000,
        options: { intervalMs: 1_500, maxObservationMs: 120_000 },
      }),
    ).toEqual({ continuePolling: false, reason: "observation_budget_elapsed" });

    expect(
      evaluateIngestionPollDecision({
        observing: true,
        sessionActive: true,
        latestState: "ACQUIRING",
        latestFailure: makeFailure(403),
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: false, reason: "auth_or_access_denied" });

    // Shared policy precedence: 403/404 takes precedence over cached terminal state, and unknown state stops fail-closed
    expect(
      evaluateIngestionPollDecision({
        observing: true,
        sessionActive: true,
        latestState: "PUBLISHED",
        latestFailure: makeFailure(403),
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: false, reason: "auth_or_access_denied" });

    expect(
      evaluateIngestionPollDecision({
        observing: true,
        sessionActive: true,
        latestState: "UNEXPECTED_STATE",
        latestFailure: null,
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: false, reason: "unknown_state" });

    // Cancel permission check distinguishes ml.ingest vs ml.ingestion.cancel / operate
    const baseSession = (permissions: string[]): SessionSnapshot => ({
      status: "authenticated",
      epoch: 1,
      principal: { user_id: "u1", tenant_id: "t1", username: "user", permissions },
      expiresAtMs: Date.now() + 3600_000,
      identityLinks: null,
      identityDiscoveryError: null,
      lastInvalidationReason: null,
      lastLogoutOutcome: null,
    });
    expect(canRequestIngestionCancel(baseSession(["ml.ingest"]))).toBe(false);
    expect(canRequestIngestionCancel(baseSession(["ml.ingestion.cancel"]))).toBe(true);
    expect(canRequestIngestionCancel(baseSession(["ml.ingestion.operate"]))).toBe(true);
  });

  it("preserves exact snapshot_id and manifest_digest in Dataset Workspace handoff (V30)", () => {
    const handoff = buildPublishedSnapshotHandoff({
      snapshot_id: "snap-ebm-fdc-01",
      job_id: "job-ebm-fdc-01",
      source_id: "c2-fdc",
      source_version: "v1",
      source_configuration_digest: "a".repeat(64),
      content_digest: "b".repeat(64),
      manifest_digest: "c".repeat(64),
      data_format: "jsonl",
      schema_version: "raw-json-object-v1",
      size_bytes: 12345,
      record_count: 280,
      created_at: 1768435200,
      source_revision: "sha256:abc",
    });
    expect(handoff.snapshot_id).toBe("snap-ebm-fdc-01");
    expect(handoff.manifest_digest).toBe("c".repeat(64));
    expect(JSON.parse(serializeSnapshotReferenceJson(handoff))).toEqual({
      snapshot_id: "snap-ebm-fdc-01",
      manifest_digest: "c".repeat(64),
    });

    expect(() =>
      buildPublishedSnapshotHandoff({
        snapshot_id: "snap-1",
        job_id: "job-1",
        source_id: "c2-fdc",
        source_version: "v1",
        source_configuration_digest: "a".repeat(64),
        content_digest: "b".repeat(64),
        manifest_digest: "",
        data_format: "jsonl",
        schema_version: "raw-json-object-v1",
        size_bytes: 10,
        record_count: 1,
        created_at: 1768435200,
        source_revision: "rev-1",
      }),
    ).toThrow();
  });

  it("enforces ManagementApiClient URL safety, Idempotency-Key header, and identity matching across FE-PR07 endpoints", async () => {
    const observedRequests: Array<{ url: string; method: string; headers: Headers }> = [];
    const { client, sessionManager } = await createAuthedClient((url, init) => {
      observedRequests.push({
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
      });
      if (url.includes("/api/v1/catalog/conn-1/columns")) {
        return jsonRes({
          items: [
            {
              name: "lot_id",
              table_type: null,
              data_format: null,
              native_type: "STRING",
              nullable: false,
              ingestion_type: "string",
              supported: true,
            },
          ],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.endsWith("/api/v1/ingestion/jobs") && init?.method === "POST") {
        return jsonRes(
          {
            job_id: "job-1",
            state: "QUEUED",
            revision: 1,
            source_id: "c2-fdc",
            source_version: "v1",
            attempt_id: null,
            attempt_count: 0,
            snapshot_id: "snap-pre-1",
            created_at: 1768435200,
            deadline: 1768435800,
            cancel_requested: false,
            error_code: null,
            status_url: "/mgmt/api/v1/ingestion/jobs/job-1",
            result_url: "/mgmt/api/v1/ingestion/jobs/job-1/result",
          },
          202,
          "req-submit-1",
        );
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-mismatch")) {
        return jsonRes({
          job_id: "job-other",
          state: "QUEUED",
          revision: 1,
          source_id: "c2-fdc",
          source_version: "v1",
          attempt_id: null,
          attempt_count: 0,
          snapshot_id: "snap-1",
          created_at: 1768435200,
          deadline: 1768435800,
          cancel_requested: false,
          error_code: null,
          status_url: "/mgmt/api/v1/ingestion/jobs/job-other",
          result_url: "/mgmt/api/v1/ingestion/jobs/job-other/result",
        });
      }
      return jsonRes({});
    });

    try {
      // Catalog column query sends wire param `schema` (not `schema_name`)
      const cols = await client.listCatalogColumns("conn-1", {
        catalog: "main",
        schema: "mfg_raw",
        table: "fdc_traces",
      });
      expect(cols.data.version_discovery).toBe("unavailable");
      expect(observedRequests[0]?.url).toContain(
        "/mgmt/api/v1/catalog/conn-1/columns?catalog=main&schema=mfg_raw&table=fdc_traces",
      );

      // Submit sends Idempotency-Key + Bearer token
      const submitted = await client.submitIngestionJob(
        { source_id: "c2-fdc", source_version: "v1" },
        "ingest-key-001",
      );
      expect(submitted.status).toBe(202);
      expect(submitted.data.job_id).toBe("job-1");
      expect(observedRequests[1]?.headers.get("Idempotency-Key")).toBe("ingest-key-001");
      expect(observedRequests[1]?.headers.get("Authorization")).toBe("Bearer tok-b2-test");

      // Rejects job identity mismatch and untrusted status/result URLs
      await expect(client.getIngestionJob("job-mismatch")).rejects.toThrow(/identity/i);
      expect(() => assertValidCatalogIdentifier("bad-hyphen")).toThrow();
      expect(() => assertValidResourceIdentifier("../escape")).toThrow();
      expect(() =>
        resolveTrustedIngestionJobStatusUrl("https://evil.example/mgmt/api/v1/ingestion/jobs/j1", "j1", undefined, ORIGIN),
      ).toThrow();
      expect(() =>
        resolveTrustedIngestionJobResultUrl("/mgmt/api/v1/ingestion/jobs/j2/result", "j1", undefined, ORIGIN),
      ).toThrow();
    } finally {
      sessionManager.dispose();
    }
  });

  it("B2-F04: validates post-admission source identity, unsafe advertised URLs, published snapshot identity, and 64-char SHA-256 digests", async () => {
    let submitScenario: "sourceMismatch" | "unsafeUrl" = "sourceMismatch";
    let resultScenario: "wrongSnapshot" | "wrongSourceVersion" | "badDigest" | "valid" = "wrongSnapshot";

    const { client, sessionManager } = await createAuthedClient((url, init) => {
      if (url.endsWith("/api/v1/ingestion/jobs") && init?.method === "POST") {
        if (submitScenario === "sourceMismatch") {
          return jsonRes(
            {
              job_id: "job-admit-1",
              state: "QUEUED",
              revision: 1,
              source_id: "c2-wafer", // mismatched! submitted c2-fdc
              source_version: "v1",
              attempt_id: null,
              attempt_count: 0,
              snapshot_id: "snap-pre-1",
              created_at: 1768435200,
              deadline: 1768435800,
              cancel_requested: false,
              error_code: null,
              status_url: "/mgmt/api/v1/ingestion/jobs/job-admit-1",
              result_url: "/mgmt/api/v1/ingestion/jobs/job-admit-1/result",
            },
            202,
            "req-post-mismatch",
          );
        }
        return jsonRes(
          {
            job_id: "job-admit-2",
            state: "QUEUED",
            revision: 1,
            source_id: "c2-fdc",
            source_version: "v1",
            attempt_id: null,
            attempt_count: 0,
            snapshot_id: "snap-pre-2",
            created_at: 1768435200,
            deadline: 1768435800,
            cancel_requested: false,
            error_code: null,
            status_url: "https://evil.example/mgmt/api/v1/ingestion/jobs/job-admit-2",
            result_url: "/mgmt/api/v1/ingestion/jobs/job-admit-2/result",
          },
          202,
          "req-post-unsafe-url",
        );
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-pub-1/result")) {
        const base = {
          snapshot_id: "snap-pub-1",
          job_id: "job-pub-1",
          source_id: "c2-fdc",
          source_version: "v1",
          source_configuration_digest: "1".repeat(64),
          content_digest: "2".repeat(64),
          manifest_digest: "3".repeat(64),
          data_format: "jsonl",
          schema_version: "raw-json-object-v1",
          size_bytes: 1024,
          record_count: 20,
          created_at: 1768435260,
          source_revision: "sha256:rev1",
        };
        if (resultScenario === "wrongSnapshot") {
          return jsonRes({ ...base, snapshot_id: "snap-different" });
        }
        if (resultScenario === "wrongSourceVersion") {
          return jsonRes({ ...base, source_version: "v2" });
        }
        if (resultScenario === "badDigest") {
          return jsonRes({ ...base, manifest_digest: "NOT-A-VALID-SHA256-HEX" });
        }
        return jsonRes(base);
      }
      return jsonRes({});
    });

    try {
      // Pre-dispatch invalid key throws UrlResolutionError -> outcome="rejected", status=null
      let preErr: unknown = null;
      try {
        await client.submitIngestionJob({ source_id: "c2-fdc", source_version: "v1" }, "bad key with spaces");
      } catch (err) {
        preErr = err;
      }
      expect(preErr).toBeInstanceOf(UrlResolutionError);
      const preNormalized = normalizeApiFailure(preErr, {
        service: "management",
        operationKind: "mutation",
      });
      expect(preNormalized.outcome).toBe("rejected");
      expect(preNormalized.status).toBeNull();

      // Post-admission mismatched source_id -> outcome="unknown", status=202, code="ADMITTED_SOURCE_MISMATCH"
      submitScenario = "sourceMismatch";
      let mismatchErr: unknown = null;
      try {
        await client.submitIngestionJob({ source_id: "c2-fdc", source_version: "v1" }, "ingest-key-f04-1");
      } catch (err) {
        mismatchErr = err;
      }
      const mismatchNormalized = normalizeApiFailure(mismatchErr, {
        service: "management",
        operationKind: "mutation",
      });
      expect(mismatchNormalized.outcome).toBe("unknown");
      expect(mismatchNormalized.status).toBe(202);
      expect(mismatchNormalized.code).toBe("ADMITTED_SOURCE_MISMATCH");
      expect(mismatchNormalized.requestId).toBe("req-post-mismatch");

      // Post-admission unsafe advertised URL -> outcome="unknown", status=202 (never treated as pre-dispatch!)
      submitScenario = "unsafeUrl";
      let unsafeUrlErr: unknown = null;
      try {
        await client.submitIngestionJob({ source_id: "c2-fdc", source_version: "v1" }, "ingest-key-f04-2");
      } catch (err) {
        unsafeUrlErr = err;
      }
      const unsafeUrlNormalized = normalizeApiFailure(unsafeUrlErr, {
        service: "management",
        operationKind: "mutation",
      });
      expect(unsafeUrlNormalized.outcome).toBe("unknown");
      expect(unsafeUrlNormalized.status).toBe(202);
      expect(unsafeUrlNormalized.requestId).toBe("req-post-unsafe-url");

      // Published result validation against authoritative observed job metadata
      resultScenario = "wrongSnapshot";
      await expect(
        client.getIngestionJobResult("job-pub-1", {
          expectedSnapshotId: "snap-pub-1",
          expectedSourceId: "c2-fdc",
          expectedSourceVersion: "v1",
        }),
      ).rejects.toThrow(/snapshot ID/i);

      resultScenario = "wrongSourceVersion";
      await expect(
        client.getIngestionJobResult("job-pub-1", {
          expectedSnapshotId: "snap-pub-1",
          expectedSourceId: "c2-fdc",
          expectedSourceVersion: "v1",
        }),
      ).rejects.toThrow(/source identity/i);

      resultScenario = "badDigest";
      await expect(
        client.getIngestionJobResult("job-pub-1", {
          expectedSnapshotId: "snap-pub-1",
          expectedSourceId: "c2-fdc",
          expectedSourceVersion: "v1",
        }),
      ).rejects.toThrow(/SHA-256/i);

      // Valid result passes and builds exact handoff
      resultScenario = "valid";
      const validResult = await client.getIngestionJobResult("job-pub-1", {
        expectedSnapshotId: "snap-pub-1",
        expectedSourceId: "c2-fdc",
        expectedSourceVersion: "v1",
      });
      const handoff = buildPublishedSnapshotHandoff(validResult.data);
      expect(handoff.snapshot_id).toBe("snap-pub-1");
      expect(handoff.manifest_digest).toBe("3".repeat(64));

      // Handoff rejects malformed manifest_digest (short / uppercase / non-hex)
      expect(() =>
        buildPublishedSnapshotHandoff({
          ...validResult.data,
          manifest_digest: "A".repeat(64),
        }),
      ).toThrow(/SHA-256/i);
      expect(() =>
        buildPublishedSnapshotHandoff({
          ...validResult.data,
          manifest_digest: "deadbeef",
        }),
      ).toThrow(/SHA-256/i);
    } finally {
      sessionManager.dispose();
    }
  });

  it("R01-A & R01-B: IngestionRecoveryStore enforces single-outstanding-intent, allows exact same-key recovery, and clears synchronously on logout", async () => {
    const { sessionManager } = await createAuthedClient(() => jsonRes({}));
    try {
      const store = getIngestionRecoveryStore(sessionManager);
      const snap = sessionManager.getSnapshot();
      const authority = {
        sessionEpoch: snap.epoch,
        tenantId: snap.principal!.tenant_id,
        actorId: snap.principal!.user_id,
      };
      const sourceA = {
        source_id: "c2-fdc",
        version: "v1",
        adapter_type: "file",
        data_format: "jsonl",
        schema_version: "raw-json-object-v1",
        limits: { max_bytes: 1024, max_records: 100, max_line_bytes: 512, timeout_seconds: 30 },
      };
      const sourceB = { ...sourceA, source_id: "c2-wafer" };
      const intentA = createIdempotentSubmissionIntent(
        "ingestion.submit",
        authority,
        "ingest-r01-a",
        JSON.stringify({ source_id: "c2-fdc", source_version: "v1" }),
      );
      const intentB = createIdempotentSubmissionIntent(
        "ingestion.submit",
        authority,
        "ingest-r01-b",
        JSON.stringify({ source_id: "c2-wafer", source_version: "v1" }),
      );

      // Begin A and mark ambiguous
      const recA = store.beginSubmission({
        source: sourceA,
        sourceKey: "c2-fdc@v1",
        draft: { maxBytes: "", maxRecords: "", timeoutSeconds: "" },
        intent: intentA,
      });
      expect(recA).not.toBeNull();
      store.markAmbiguous(recA!, "Timeout", null);
      expect(store.getSnapshot()?.status).toBe("ambiguous");

      // R01-A: Distinct source B CANNOT overwrite unresolved A
      const blockedB = store.beginSubmission({
        source: sourceB,
        sourceKey: "c2-wafer@v1",
        draft: { maxBytes: "", maxRecords: "", timeoutSeconds: "" },
        intent: intentB,
      });
      expect(blockedB).toBeNull();
      expect(store.getSnapshot()?.intent.idempotencyKey).toBe("ingest-r01-a");

      // Exact same-key recovery for A IS allowed
      const retryA = store.beginSubmission({
        source: sourceA,
        sourceKey: "c2-fdc@v1",
        draft: { maxBytes: "", maxRecords: "", timeoutSeconds: "" },
        intent: intentA,
      });
      expect(retryA).not.toBeNull();
      store.markAmbiguous(retryA!, "Still ambiguous", null);

      // R01-B: Logout synchronously clears volatile recovery state
      await sessionManager.logout();
      expect(store.getSnapshot()).toBeNull();
    } finally {
      sessionManager.dispose();
    }
  });
});

describe("IDE-PR05 Management Explorer read contract", () => {
  it("sends six authenticated GETs and encodes exact object identities once", async () => {
    const requests: { url: URL; init?: RequestInit | undefined }[] = [];
    const { client, sessionManager } = await createAuthedClient((url, init) => {
      requests.push({ url: new URL(url, ORIGIN), init });
      return jsonRes({});
    });
    const abort = new AbortController();
    const opts = { signal: abort.signal, timeoutMs: 35_000 };
    const bucket = "sample-data";
    const key = " equipment/測試%2F +é ";
    const cursor = "x".repeat(43);
    try {
      await client.verifyCatalogTable("warehouse", { catalog: "lab", schema: "fdc", table: "trace" }, opts);
      await client.searchCatalogTables("warehouse", { catalog: "lab", schema: "fdc", prefix: "trace_", offset: 50, limit: 50 }, opts);
      await client.verifyOracleTable("reader", { owner: "LAB", table: "TRACE" }, opts);
      await client.searchOracleTables("reader", { owner: "LAB", prefix: "TRACE_", offset: 25, limit: 25 }, opts);
      await client.verifyS3Object("reader", { bucket, key }, opts);
      await client.searchS3Objects("reader", { bucket, prefix: "導 +%2F/", name_prefix: " +%2B", limit: 25, cursor }, opts);
      expect(requests.map(({ url }) => url.pathname)).toEqual([
        "/mgmt/api/v1/catalog/warehouse/table", "/mgmt/api/v1/catalog/warehouse/tables/search",
        "/mgmt/api/v1/catalog/native/oracle/reader/table", "/mgmt/api/v1/catalog/native/oracle/reader/tables/search",
        "/mgmt/api/v1/catalog/native/s3/reader/object", "/mgmt/api/v1/catalog/native/s3/reader/objects/search",
      ]);
      expect(requests.map(({ url }) => Object.fromEntries(url.searchParams))).toEqual([
        { catalog: "lab", schema: "fdc", table: "trace" },
        { catalog: "lab", schema: "fdc", prefix: "trace_", offset: "50", limit: "50" },
        { owner: "LAB", table: "TRACE" }, { owner: "LAB", prefix: "TRACE_", offset: "25", limit: "25" },
        { bucket, key }, { bucket, prefix: "導 +%2F/", name_prefix: " +%2B", limit: "25", cursor },
      ]);
      expect(requests[4]?.url.search).toContain("%252F+%2B");
      for (const { url, init } of requests) {
        expect(new Set(url.searchParams.keys()).size).toBe(url.searchParams.size);
        expect(init?.method).toBe("GET");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok-b2-test");
        expect(init?.signal).toBeInstanceOf(AbortSignal);
      }
      const next = await client.searchS3Objects("reader", { bucket, prefix: "", name_prefix: "a", limit: 25, cursor: null }, opts);
      expect(next.status).toBe(200);
      expect(requests.at(-1)?.url.searchParams.has("cursor")).toBe(false);
    } finally {
      sessionManager.dispose();
    }
  });
});
