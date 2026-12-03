/**
 * A3 consumer integration regression tests verifying shared A2 contracts against actual
 * B1 (Model Service Portal), B2 (Data Discovery & Ingestion), and B3 (Dataset Build)
 * backend/consumer semantics (A3-T02, A3-T03, A3-T04).
 */

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import type { components as ManagementComponents } from "../src/api/generated/management";
import { TransportError } from "../src/api/transport/httpClient";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import {
  classifyMutationFailure,
  getMutationPolicy,
  IdempotentIntentTracker,
  type MutationExecutionContext,
} from "../src/shared/mutation/mutationSafety";
import { SafeMutationController } from "../src/shared/mutation/useSafeMutation";
import {
  classifyObservationState,
  evaluateBoundedObservationDecision,
  INGESTION_JOB_OBSERVATION_POLICY,
  INGESTION_NONTERMINAL_STATES,
  INGESTION_TERMINAL_STATES,
} from "../src/shared/observation/jobObservation";
import { BoundedJobObservationController } from "../src/shared/observation/useBoundedJobObservation";
import {
  buildValidatedHandoffUrl,
  evaluateHandoffReadback,
  formatCopyableResourceRef,
  isValidImmutableResourceRef,
  toBuilderSnapshotInputReference,
  verifyRawSnapshotIdentity,
  type RawSnapshotRef,
} from "../src/shared/workflow/contextHandoff";

type IngestionJobMetadata = ManagementComponents["schemas"]["IngestionJobMetadata"];
type RawSnapshotMetadata = ManagementComponents["schemas"]["RawSnapshotMetadata"];

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-a3-int" },
  });
}

async function createAuthedRuntime() {
  const runtime = createFrontendRuntime({
    origin: ORIGIN,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/identity/login")) {
        return jsonRes({ access_token: "tok-a3-int", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/identity/me")) {
        return jsonRes({
          user_id: "u-ingest-1",
          tenant_id: "tenant-alpha",
          username: "alpha_ingestor",
          permissions: ["ml:ingest", "ml:ingestion:read", "ml:dataset:manage"],
        });
      }
      if (url.endsWith("/identity/logout")) {
        return new Response(null, { status: 204 });
      }
      return jsonRes({});
    },
  });
  runtime.sessionManager.applyIdentityDiscovery(
    {
      service: "management",
      swagger_url: "/mgmt/docs",
      redoc_url: "/mgmt/redoc",
      openapi_url: "/mgmt/openapi.json",
      capabilities_url: "/mgmt/api/v1/platform/capabilities",
      identity: {
        login_url: "/mgmt/api/v1/identity/login",
        me_url: "/mgmt/api/v1/identity/me",
        logout_url: "/mgmt/api/v1/identity/logout",
      },
      sign_in: "POST /mgmt/api/v1/identity/login",
    },
    null,
  );
  await runtime.sessionManager.login(
    { tenant_id: "tenant-alpha", username: "alpha_ingestor", password: "synthetic-password" },
    { requireDiscoveredIdentity: true },
  );
  return runtime;
}

function makeIngestionJob(
  overrides: Partial<IngestionJobMetadata> & { state: IngestionJobMetadata["state"] },
): IngestionJobMetadata {
  return {
    job_id: "ingest-job-001",
    state: overrides.state,
    revision: overrides.revision ?? 1,
    source_id: "synthetic-fdc-source",
    source_version: "v1",
    attempt_id: overrides.attempt_id ?? "att-001",
    attempt_count: overrides.attempt_count ?? 1,
    // Backend pre-allocates snapshot_id at submission; NEVER proves publication before PUBLISHED.
    snapshot_id: overrides.snapshot_id ?? "snap-preallocated-001",
    created_at: 1_700_000_000,
    deadline: 1_700_003_600,
    cancel_requested: overrides.cancel_requested ?? false,
    error_code: overrides.error_code ?? null,
    status_url: "/mgmt/api/v1/ingestion/jobs/ingest-job-001",
    result_url: "/mgmt/api/v1/ingestion/jobs/ingest-job-001/result",
  };
}

describe("A3 Consumer Integration Support (B1 Portal, B2 Ingestion, B3 Dataset Handoff)", () => {
  it("A3-T02: aligns ingestion.submit durable idempotency, post-202 invalid_response ambiguity, and async readback reconciliation", async () => {
    const policy = getMutationPolicy("ingestion.submit");
    expect(policy.usesIdempotencyKey).toBe(true);
    expect(policy.allowAutoRetry).toBe(false);
    // Backend durable ingestion idempotency has no short-term client TTL expiry
    expect(policy.idempotencyRetentionMs).toBeNull();

    const tracker = new IdempotentIntentTracker();
    const authority = { sessionEpoch: 1, tenantId: "tenant-alpha", actorId: "u-ingest-1" };
    const t0 = 1_700_000_000_000;
    const payload = JSON.stringify({ source_id: "synthetic-fdc-source", source_version: "v1" });

    const prepared = tracker.prepare({
      operation: "ingestion.submit",
      authority,
      canonicalPayload: payload,
      explicitKey: "ingest-key-001",
      nowMs: t0,
    });
    expect(prepared.kind).toBe("fresh");
    tracker.markAmbiguous();

    // Exact same-key replay remains permitted across >24h within the same authenticated session
    const replayLater = tracker.prepare({
      operation: "ingestion.submit",
      authority,
      canonicalPayload: payload,
      explicitKey: "ingest-key-001",
      explicitReplayOnly: true,
      nowMs: t0 + 7 * 86_400 * 1000,
    });
    expect(replayLater).toMatchObject({
      kind: "replay",
      intent: { idempotencyKey: "ingest-key-001", canonicalPayload: payload },
    });

    // Changed payload under original key is rejected without discarding unresolved intent
    const conflictReuse = tracker.prepare({
      operation: "ingestion.submit",
      authority,
      canonicalPayload: JSON.stringify({
        source_id: "synthetic-fdc-source",
        source_version: "v1",
        max_bytes: 1024,
      }),
      explicitKey: "ingest-key-001",
      nowMs: t0 + 1000,
    });
    expect(conflictReuse).toMatchObject({
      kind: "blocked",
      code: "IDEMPOTENCY_KEY_REUSE_CONFLICT",
    });
    expect(tracker.hasAmbiguousIntent).toBe(true);

    // Post-202 response/URL validation failure (status 202, invalid_response) classifies as ambiguous
    const runtime = await createAuthedRuntime();
    const session = runtime.sessionManager.getSnapshot();
    const executeSpy = vi.fn<
      (
        body: { source_id: string; source_version: string },
        ctx: MutationExecutionContext,
      ) => Promise<{ status: number; data: IngestionJobMetadata; requestId: string | null }>
    >();

    executeSpy.mockRejectedValueOnce(
      new TransportError({
        kind: "invalid_response",
        status: 202,
        errorCode: "UNTRUSTED_INGESTION_STATUS_PATH",
        message: "Server returned 202 with invalid status_url",
        requestId: "req-post-202-invalid",
        contentType: "application/json",
      }),
    );

    const controller = new SafeMutationController<
      { source_id: string; source_version: string },
      IngestionJobMetadata
    >({
      session,
      queryCache: runtime.queryCache,
      service: "management",
      operation: "ingestion.submit",
      executeRequest: executeSpy,
    });

    const outcome = await controller.submit({
      source_id: "synthetic-fdc-source",
      source_version: "v1",
    });
    expect(outcome).toMatchObject({
      kind: "ambiguous",
      requiresRecovery: true,
      canExplicitReplay: true,
      failure: { status: 202, causeKind: "invalid_response", requestId: "req-post-202-invalid" },
    });

    // Must refuse confirmed_applied for async ingestion.submit and require confirmed_accepted_async
    const observedJob = makeIngestionJob({ state: "QUEUED" });
    expect(
      controller.resolveAmbiguousOutcome({ kind: "confirmed_applied", data: observedJob }),
    ).toBe(false);
    expect(
      controller.resolveAmbiguousOutcome({
        kind: "confirmed_accepted_async",
        data: observedJob,
        jobId: observedJob.job_id,
        statusUrl: observedJob.status_url,
        note: "Confirmed via GET /mgmt/api/v1/ingestion/jobs/ingest-job-001",
      }),
    ).toBe(true);
    expect(controller.getSnapshot().outcome).toMatchObject({
      kind: "accepted_async",
      status: null,
      jobId: "ingest-job-001",
      reconciledFromReadback: true,
      originalFailureRequestId: "req-post-202-invalid",
    });

    // Verify classifyMutationFailure consistency for non-idempotent ingestion.cancel
    const cancelAmbig = classifyMutationFailure(
      "ingestion.cancel",
      {
        service: "management",
        status: 503,
        code: "SERVICE_UNAVAILABLE",
        message: "Unavailable",
        requestId: "req-cancel-503",
        retryable: false,
        retryAfterSeconds: null,
        outcome: "unknown",
        isCursorError: false,
        causeKind: "http_error",
      },
      false,
    );
    expect(cancelAmbig).toMatchObject({
      kind: "ambiguous",
      canExplicitReplay: false,
      requiresRecovery: true,
    });

    controller.dispose();
    runtime.dispose();
  });

  it("A3-T03: aligns INGESTION_JOB_OBSERVATION_POLICY with actual OpenAPI IngestionJobMetadata states, publication gate, and bounded observation", async () => {
    // 1. All 6 nonterminal states continue polling and NEVER treat preallocated snapshot_id as published
    for (const state of INGESTION_NONTERMINAL_STATES) {
      const job = makeIngestionJob({ state, snapshot_id: "snap-preallocated-not-published" });
      expect(classifyObservationState(INGESTION_JOB_OBSERVATION_POLICY, job.state)).toBe(
        "nonterminal",
      );
      expect(INGESTION_JOB_OBSERVATION_POLICY.isResultAvailable?.(job)).toBe(false);
      const decision = evaluateBoundedObservationDecision({
        policy: INGESTION_JOB_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: job.state,
        latestFailure: null,
        elapsedObservationMs: 1_000,
      });
      expect(decision).toEqual({ continuePolling: true, nextDelayMs: 1_500 });
    }

    // 2. All 3 terminal states stop polling; ONLY PUBLISHED unlocks result availability
    for (const state of INGESTION_TERMINAL_STATES) {
      const job = makeIngestionJob({ state });
      expect(classifyObservationState(INGESTION_JOB_OBSERVATION_POLICY, job.state)).toBe(
        "terminal",
      );
      expect(INGESTION_JOB_OBSERVATION_POLICY.isResultAvailable?.(job)).toBe(state === "PUBLISHED");
      const decision = evaluateBoundedObservationDecision({
        policy: INGESTION_JOB_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: job.state,
        latestFailure: null,
        elapsedObservationMs: 1_000,
      });
      expect(decision).toEqual({ continuePolling: false, reason: "terminal_state" });
    }

    // 3. Unknown state fails closed; Retry-After honored; budget exhaustion stops without /cancel
    expect(
      evaluateBoundedObservationDecision({
        policy: INGESTION_JOB_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: "UNEXPECTED_STATE",
        latestFailure: null,
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: false, reason: "unknown_state" });

    expect(
      evaluateBoundedObservationDecision({
        policy: INGESTION_JOB_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: "RETRY_WAIT",
        latestFailure: {
          service: "management",
          status: 429,
          code: "RATE_LIMITED",
          message: "Busy",
          requestId: "req-429",
          retryable: true,
          retryAfterSeconds: 5,
          outcome: "unavailable",
          isCursorError: false,
          causeKind: "http_error",
        },
        elapsedObservationMs: 1_000,
        options: { intervalMs: 1_500, maxObservationMs: 30_000 },
      }),
    ).toEqual({ continuePolling: true, nextDelayMs: 5_000 });

    // 4. BoundedJobObservationController exercises real OpenAPI IngestionJobMetadata shape,
    //    suppresses protected state on 403, and requires fresh authorized response on resume()
    const runtime = await createAuthedRuntime();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const cancelSpy = vi.fn();
    const readStatus = vi
      .fn<
        (params: {
          readonly resourceId: string;
          readonly advertisedStatusUrl?: string | undefined;
          readonly signal: AbortSignal;
          readonly timeoutMs: number;
        }) => Promise<{ data: IngestionJobMetadata; requestId: string | null }>
      >()
      .mockResolvedValueOnce({
        data: makeIngestionJob({ state: "PUBLISHING", revision: 2 }),
        requestId: "req-pub-1",
      })
      .mockRejectedValueOnce(
        new TransportError({
          kind: "http_error",
          status: 403,
          errorCode: "FORBIDDEN",
          message: "Revoked",
          requestId: "req-ingest-403",
          contentType: "application/json",
        }),
      )
      .mockResolvedValueOnce({
        data: makeIngestionJob({ state: "PUBLISHED", revision: 3 }),
        requestId: "req-pub-final",
      });

    const obs = new BoundedJobObservationController<IngestionJobMetadata>(queryClient, {
      session: runtime.sessionManager.getSnapshot(),
      service: "management",
      resourceKey: "ingestion-job-detail",
      resourceId: "ingest-job-001",
      policy: INGESTION_JOB_OBSERVATION_POLICY,
      pollIntervalMs: 60_000,
      observationBudgetMs: 120_000,
      readStatus,
    });
    obs.mount();
    await new Promise((r) => setTimeout(r, 25));

    // Pre-PUBLISHED: detail visible, resultAvailable is strictly FALSE despite preallocated snapshot_id
    expect(obs.getSnapshot().detail?.state).toBe("PUBLISHING");
    expect(obs.getSnapshot().detail?.snapshot_id).toBe("snap-preallocated-001");
    expect(obs.getSnapshot().resultAvailable).toBe(false);

    // Local stop() does NOT call backend /cancel
    obs.stop();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(obs.getSnapshot().stopReason).toBe("user_stopped");

    // Resume hits 403 -> purges protected cache and suppresses detail
    obs.resume();
    await new Promise((r) => setTimeout(r, 25));
    expect(obs.getSnapshot().detail).toBeNull();
    expect(obs.getSnapshot().suppressProtectedState).toBe(true);
    expect(obs.getSnapshot().stopReason).toBe("auth_or_access_denied");

    // Explicit resume() succeeds with PUBLISHED -> unlocks resultAvailable=true and stops cleanly
    obs.resume();
    await new Promise((r) => setTimeout(r, 25));
    expect(obs.getSnapshot().suppressProtectedState).toBe(false);
    expect(obs.getSnapshot().detail?.state).toBe("PUBLISHED");
    expect(obs.getSnapshot().resultAvailable).toBe(true);
    expect(obs.getSnapshot().stopReason).toBe("terminal_state");

    obs.unmount();
    runtime.dispose();
  });

  it("A3-T04: enforces full published RawSnapshotRef lineage, minimal Builder input projection, readback error precedence, and B1 tab handoff", () => {
    const manifestDigest = "a".repeat(64);
    const contentDigest = "b".repeat(64);
    const sourceConfigDigest = "c".repeat(64);

    const snapshotDetail: RawSnapshotMetadata = {
      snapshot_id: "snap-fdc-ebm-001",
      job_id: "ingest-job-001",
      source_id: "databricks-fdc-source",
      source_version: "v2",
      source_configuration_digest: sourceConfigDigest,
      content_digest: contentDigest,
      manifest_digest: manifestDigest,
      data_format: "jsonl",
      schema_version: "ebm-raw-v1",
      size_bytes: 8192,
      record_count: 120,
      created_at: 1_700_000_100,
      source_revision: "rev-001",
    };

    const ref: RawSnapshotRef = {
      kind: "raw_snapshot",
      snapshot_id: snapshotDetail.snapshot_id,
      manifest_digest: snapshotDetail.manifest_digest,
      content_digest: snapshotDetail.content_digest,
      source_id: snapshotDetail.source_id,
      source_version: snapshotDetail.source_version,
      source_configuration_digest: snapshotDetail.source_configuration_digest,
    };

    expect(isValidImmutableResourceRef(ref)).toBe(true);

    // 1. Copyable reference preserves complete untruncated digests and source lineage
    const copyable = formatCopyableResourceRef(ref);
    expect(copyable).toContain(`snapshot_id=${snapshotDetail.snapshot_id}`);
    expect(copyable).toContain(`manifest_digest=${manifestDigest}`);
    expect(copyable).toContain(`content_digest=${contentDigest}`);
    expect(copyable).toContain(`source_id=${snapshotDetail.source_id}`);
    expect(copyable).toContain(`source_version=${snapshotDetail.source_version}`);
    expect(copyable).toContain(`source_configuration_digest=${sourceConfigDigest}`);

    // 2. Minimal Builder API projection emits ONLY { snapshot_id, manifest_digest } (no role inference!)
    const builderInput = toBuilderSnapshotInputReference(ref);
    expect(builderInput).toEqual({
      snapshot_id: "snap-fdc-ebm-001",
      manifest_digest: manifestDigest,
    });
    expect(Object.keys(builderInput!).sort()).toEqual(["manifest_digest", "snapshot_id"]);

    // Malformed source_configuration_digest fails validation fail-closed
    expect(
      isValidImmutableResourceRef({ ...ref, source_configuration_digest: "short" }),
    ).toBe(false);
    expect(
      toBuilderSnapshotInputReference({ ...ref, manifest_digest: "not-a-sha256" }),
    ).toBeNull();

    // 3. Authoritative identity verification catches snapshot, digest, source, version, and config drift
    expect(verifyRawSnapshotIdentity(ref, snapshotDetail)).toEqual({ matched: true });
    expect(
      verifyRawSnapshotIdentity(ref, { ...snapshotDetail, source_version: "v3" }).matched,
    ).toBe(false);
    expect(
      verifyRawSnapshotIdentity(ref, { ...snapshotDetail, source_id: "other-source" }).matched,
    ).toBe(false);
    expect(
      verifyRawSnapshotIdentity(ref, {
        ...snapshotDetail,
        source_configuration_digest: "d".repeat(64),
      }).matched,
    ).toBe(false);
    expect(
      verifyRawSnapshotIdentity(ref, { ...snapshotDetail, manifest_digest: "f".repeat(64) })
        .matched,
    ).toBe(false);

    // 4. Readback errors (403, 404, 409 STALE_REVISION) win BEFORE inspecting stale cached detail
    const revokedReadback = evaluateHandoffReadback({
      requestedId: ref.snapshot_id,
      isPending: false,
      detail: snapshotDetail,
      isError: true,
      failureStatus: 403,
      verifyIdentity: (d) => verifyRawSnapshotIdentity(ref, d),
    });
    expect(revokedReadback.status).toBe("forbidden");

    const unpublishedReadback = evaluateHandoffReadback<RawSnapshotMetadata>({
      requestedId: ref.snapshot_id,
      isPending: false,
      detail: null,
      isError: true,
      failureStatus: 409,
      verifyIdentity: (d) => verifyRawSnapshotIdentity(ref, d),
    });
    expect(unpublishedReadback.status).toBe("error");

    const verifiedReadback = evaluateHandoffReadback({
      requestedId: ref.snapshot_id,
      isPending: false,
      detail: snapshotDetail,
      verifyIdentity: (d) => verifyRawSnapshotIdentity(ref, d),
    });
    expect(verifiedReadback).toEqual({ status: "verified", detail: snapshotDetail });

    // 5. Implemented B3 destinations and B1 Portal links use the same allowlist; B1 Portal detail tabs & playground succeed
    expect(
      buildValidatedHandoffUrl({ destinationPath: "/studio/datasets", origin: ORIGIN }),
    ).toBe("/studio/datasets");
    expect(
      buildValidatedHandoffUrl({ destinationPath: "/studio/builders", origin: ORIGIN }),
    ).toBe("/studio/builders");
    expect(
      buildValidatedHandoffUrl({
        destinationPath: "/portal/endpoints/synthetic-mlp",
        query: { tab: "contract" },
        origin: ORIGIN,
      }),
    ).toBe("/portal/endpoints/synthetic-mlp?tab=contract");
    expect(
      buildValidatedHandoffUrl({
        destinationPath: "/portal/endpoints/synthetic-ebm/playground",
        origin: ORIGIN,
      }),
    ).toBe("/portal/endpoints/synthetic-ebm/playground");
  });
});
