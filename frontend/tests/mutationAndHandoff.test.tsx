import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { TransportError } from "../src/api/transport/httpClient";
import { RouterProvider } from "../src/app/router";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import {
  buildDiagnosticFromApiFailure,
  buildSanitizedDiagnosticSummary,
} from "../src/shared/diagnostics/diagnostics";
import type { ApiFailure } from "../src/shared/errors/apiFailure";
import {
  classifyMutationFailure,
  classifyMutationSuccess,
  getMutationPolicy,
  IdempotentIntentTracker,
  InFlightMutationGuard,
  isIdempotentSubmissionOperation,
  type MutationExecutionContext,
} from "../src/shared/mutation/mutationSafety";
import { SafeMutationController } from "../src/shared/mutation/useSafeMutation";
import { PROTECTED_RESOURCE_SCOPES } from "../src/shared/query/queryConventions";
import { TRAINING_IDEMPOTENCY_RETENTION_MS } from "../src/shared/retry/retryPolicy";
import { ResourcePicker } from "../src/shared/ui/ResourcePicker";
import { RoleHandoffCard } from "../src/shared/ui/RoleHandoffCard";
import {
  buildCopyableRoleHandoffText,
  buildValidatedHandoffUrl,
  evaluateHandoffReadback,
  formatCopyableResourceRef,
  formatResourceRefSummary,
  isValidImmutableResourceRef,
  parseUnverifiedContextParams,
  verifyDatasetVersionIdentity,
  verifyModelBindingIdentity,
  verifyRawSnapshotIdentity,
  type DatasetVersionRef,
  type ModelBindingRef,
  type RawSnapshotRef,
} from "../src/shared/workflow/contextHandoff";

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-mut-test" },
  });
}

async function createAuthedRuntime() {
  const runtime = createFrontendRuntime({
    origin: ORIGIN,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/identity/login")) {
        return jsonRes({ access_token: "tok-mut-test", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/identity/me")) {
        return jsonRes({
          user_id: "u-mut-1",
          tenant_id: "tenant-alpha",
          username: "alpha_operator",
          permissions: ["ml.train", "ml.deploy", "ml.model.approve"],
        });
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
    { tenant_id: "tenant-alpha", username: "alpha_operator", password: "synthetic-password-123" },
    { requireDiscoveredIdentity: true },
  );
  return runtime;
}

describe("FE05-T04 / T05 / T06: Resource picker, context handoff, mutation safety, diagnostics, and role handoff", () => {
  it("A2-V18 / A2-V19 / A2-V20 / A2-V30: enforces pinned immutable refs, empty paginated picker continuation, stale handoff readback, and explicit non-auto-executing handoffs", () => {
    // A2-V18: Pinned immutable refs validate digests and reject reserved mutable 'latest'
    const validSnap: RawSnapshotRef = {
      kind: "raw_snapshot",
      snapshot_id: "snap-fdc-001",
      manifest_digest: "a".repeat(64),
    };
    const badSnap: RawSnapshotRef = {
      kind: "raw_snapshot",
      snapshot_id: "snap-fdc-001",
      manifest_digest: "not-a-sha256",
    };
    const validDataset: DatasetVersionRef = {
      kind: "dataset_version",
      dataset_id: "ebm-replay",
      version: "v1",
    };
    const latestDataset: DatasetVersionRef = {
      kind: "dataset_version",
      dataset_id: "ebm-replay",
      version: "latest",
    };

    expect(isValidImmutableResourceRef(validSnap)).toBe(true);
    expect(isValidImmutableResourceRef(badSnap)).toBe(false);
    expect(isValidImmutableResourceRef(validDataset)).toBe(true);
    expect(isValidImmutableResourceRef(latestDataset)).toBe(false);
    expect(formatResourceRefSummary(validSnap)).toContain("snap-fdc-001");

    // A2-V19: Empty paginated ResourcePicker preserves continuation controls
    const emptyPickerHtml = renderToStaticMarkup(
      <ResourcePicker
        title="Published Raw Snapshots"
        caption="Published snapshots"
        status="empty"
        items={[]}
        getKey={(item: { snapshot_id: string }) => item.snapshot_id}
        columns={[{ key: "id", header: "Snapshot", render: (r) => r.snapshot_id }]}
        selectedKeys={[]}
        onSelect={() => undefined}
        paginationFooter={
          <div>
            <button type="button">First Page</button>
            <button type="button">Next Page</button>
          </div>
        }
        testId="snapshot-picker"
      />,
    );
    expect(emptyPickerHtml).toContain('data-testid="snapshot-picker-table-footer"');
    expect(emptyPickerHtml).toContain("First Page");
    expect(emptyPickerHtml).toContain("Next Page");

    // A2-V20 / Finding 03: Authoritative readback MUST verify identity and evaluate errors BEFORE detail
    const parsedCtx = parseUnverifiedContextParams("?dataset=latest&job=job-123");
    expect(parsedCtx.requiresReadbackVerification).toBe(true);
    expect(parsedCtx.dataset).toBeNull();
    expect(parsedCtx.rejectedKeys).toEqual(["dataset"]);
    expect(parsedCtx.job).toBe("job-123");

    const expectedDataset: DatasetVersionRef = {
      kind: "dataset_version",
      dataset_id: "ebm-replay",
      version: "v1",
      content_digest: "c".repeat(64),
    };
    const matchingDatasetDetail = {
      dataset_id: "ebm-replay",
      version: "v1",
      content_digest: "c".repeat(64),
      schema_version: "ebm-v1",
    };

    // 1. Requested resource A with returned resource B -> identity_mismatch
    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: { ...matchingDatasetDetail, dataset_id: "other-dataset" },
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      }),
    ).toMatchObject({ status: "identity_mismatch" });

    // 2. Correct dataset ID with wrong version -> identity_mismatch
    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: { ...matchingDatasetDetail, version: "v2" },
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      }),
    ).toMatchObject({ status: "identity_mismatch" });

    // 3. Content digest mismatch & RawSnapshot manifest_digest mismatch -> identity_mismatch
    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: { ...matchingDatasetDetail, content_digest: "d".repeat(64) },
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      }),
    ).toMatchObject({ status: "identity_mismatch" });

    expect(
      evaluateHandoffReadback({
        requestedId: validSnap.snapshot_id,
        isPending: false,
        detail: { snapshot_id: validSnap.snapshot_id, manifest_digest: "f".repeat(64) },
        verifyIdentity: (d) => verifyRawSnapshotIdentity(validSnap, d),
      }),
    ).toMatchObject({ status: "identity_mismatch" });

    // 4. 401, 403, 404, and 503 with stale cached detail MUST NEVER return verified
    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: matchingDatasetDetail,
        isError: true,
        failureStatus: 401,
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      }),
    ).toMatchObject({ status: "unauthorized" });

    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: matchingDatasetDetail,
        isError: true,
        failureStatus: 403,
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      }),
    ).toMatchObject({ status: "forbidden" });

    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: matchingDatasetDetail,
        isError: true,
        failureStatus: 404,
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      }),
    ).toMatchObject({ status: "not_found" });

    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: matchingDatasetDetail,
        isError: true,
        failureStatus: 503,
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      }),
    ).toMatchObject({ status: "unavailable" });

    // 5. Correct authoritative identity with incompatible configuration -> incompatible
    expect(
      evaluateHandoffReadback({
        requestedId: "ebm-replay",
        isPending: false,
        detail: { ...matchingDatasetDetail, schema_version: "mlp-v1" },
        verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
        checkCompatible: (d) => ({
          compatible: d.schema_version === "ebm-v1",
          reason: "Dataset schema does not match EBM recipe requirement.",
        }),
      }),
    ).toEqual({
      status: "incompatible",
      reason: "Dataset schema does not match EBM recipe requirement.",
    });

    // 6. Successful authoritative identity + compatibility verification -> verified
    const verified = evaluateHandoffReadback({
      requestedId: "ebm-replay",
      isPending: false,
      detail: matchingDatasetDetail,
      verifyIdentity: (d) => verifyDatasetVersionIdentity(expectedDataset, d),
      checkCompatible: (d) => ({ compatible: d.schema_version === "ebm-v1" }),
    });
    expect(verified).toEqual({ status: "verified", detail: matchingDatasetDetail });

    // Model binding digest verification
    const expectedBinding: ModelBindingRef = {
      kind: "model_binding",
      binding_id: "bind-ebm-1",
      manifest_digest: "e".repeat(64),
    };
    expect(
      verifyModelBindingIdentity(expectedBinding, {
        binding_id: "bind-ebm-1",
        manifest_digest: "e".repeat(64),
      }),
    ).toEqual({ matched: true });
    expect(
      verifyModelBindingIdentity(expectedBinding, {
        binding_id: "bind-ebm-1",
        manifest_digest: "0".repeat(64),
      }).matched,
    ).toBe(false);

    // A2-V30: Handoff URL builder validates against returnTo allowlist and never auto-executes
    expect(
      buildValidatedHandoffUrl({
        destinationPath: "/studio",
        query: { dataset: "ebm-replay", binding: "bind-1" },
        origin: ORIGIN,
      }),
    ).toBe("/studio?dataset=ebm-replay&binding=bind-1");
    expect(
      buildValidatedHandoffUrl({
        destinationPath: "/studio",
        query: { dataset: "latest" },
        origin: ORIGIN,
      }),
    ).toBeNull();
    expect(
      buildValidatedHandoffUrl({
        destinationPath: "/mgmt/api/v1/training/jobs",
        origin: ORIGIN,
      }),
    ).toBeNull();
  });

  it("A2-V21 / A2-V22 / A2-V23 / A2-V24 / A2-V25 / A2-V26: enforces synchronous double-submit mutex, idempotent intent replay vs payload change, non-idempotent policy, HTTP 202 vs completion, and session fencing", () => {
    // A2-V21: Synchronous double-submit guard rejects rapid duplicate invocations before React renders
    const guard = new InFlightMutationGuard();
    const token1 = guard.tryAcquire();
    expect(token1).not.toBeNull();
    expect(guard.tryAcquire()).toBeNull();
    expect(guard.isLocked).toBe(true);

    // Wrong/stale token cannot release active lock
    expect(guard.release(token1! + 99)).toBe(false);
    expect(guard.isLocked).toBe(true);
    expect(guard.release(token1!)).toBe(true);
    expect(guard.isLocked).toBe(false);

    // Session reset invalidates active lock so old completion cannot unlock a new session's execution
    const oldToken = guard.tryAcquire()!;
    guard.resetOnSessionEnd();
    const newToken = guard.tryAcquire()!;
    expect(guard.release(oldToken)).toBe(false);
    expect(guard.isLocked).toBe(true);
    expect(guard.release(newToken)).toBe(true);

    // A2-V22 / A2-V23 / A2-V26: IdempotentIntentTracker preserves key on exact replay,
    // rotates key on changed payload, respects Training 86,400s retention, and drops intent on session change
    const tracker = new IdempotentIntentTracker();
    const authEpoch1 = { sessionEpoch: 1, tenantId: "tenant-alpha", actorId: "u-1" };
    const payloadA = JSON.stringify({ dataset: "ebm-1", epochs: 5 });
    const payloadB = JSON.stringify({ dataset: "ebm-1", epochs: 10 });

    const first = tracker.prepare({
      operation: "training.submit",
      authority: authEpoch1,
      canonicalPayload: payloadA,
      nowMs: 1_000,
    });
    expect(first.kind).toBe("fresh");
    if (first.kind !== "fresh") return;
    const originalKey = first.intent.idempotencyKey;

    // Ambiguous failure preserves intent for exact replay (A2-V22)
    tracker.markAmbiguous();
    const replay = tracker.prepare({
      operation: "training.submit",
      authority: authEpoch1,
      canonicalPayload: payloadA,
      explicitReplayOnly: true,
      nowMs: 5_000,
    });
    expect(replay.kind).toBe("replay");
    if (replay.kind === "replay") {
      expect(replay.intent.idempotencyKey).toBe(originalKey);
      expect(replay.intent.canonicalPayload).toBe(payloadA);
    }

    // Expired Training 86,400s retention blocks blind replay after ambiguous outcome
    const expired = tracker.prepare({
      operation: "training.submit",
      authority: authEpoch1,
      canonicalPayload: payloadA,
      nowMs: 1_000 + TRAINING_IDEMPOTENCY_RETENTION_MS + 1,
    });
    expect(expired.kind).toBe("blocked");

    // A2-V23 / Finding 02: Changed payload while ambiguous is BLOCKED (not silently discarded!)
    const blockedChangedWhileAmbiguous = tracker.prepare({
      operation: "training.submit",
      authority: authEpoch1,
      canonicalPayload: payloadB,
      nowMs: 6_000,
    });
    expect(blockedChangedWhileAmbiguous).toMatchObject({
      kind: "blocked",
      code: "AMBIGUOUS_INTENT_UNRESOLVED",
    });

    // After non-ambiguous confirmation, changed payload rotates to a fresh key (never reuses old key)
    tracker.markConfirmed();
    const firstNonAmbiguous = tracker.prepare({
      operation: "training.submit",
      authority: authEpoch1,
      canonicalPayload: payloadA,
      nowMs: 6_100,
    });
    expect(firstNonAmbiguous.kind).toBe("fresh");
    if (firstNonAmbiguous.kind !== "fresh") return;
    const keyBeforeChange = firstNonAmbiguous.intent.idempotencyKey;

    const changed = tracker.prepare({
      operation: "training.submit",
      authority: authEpoch1,
      canonicalPayload: payloadB,
      nowMs: 6_200,
    });
    expect(changed.kind).toBe("fresh");
    if (changed.kind === "fresh") {
      expect(changed.replacedChangedIntent).toBe(true);
      expect(changed.intent.idempotencyKey).not.toBe(keyBeforeChange);
    }

    // A2-V26: Different session epoch / account clears previous intent and blocks replay
    const crossSessionReplay = tracker.prepare({
      operation: "training.submit",
      authority: { sessionEpoch: 2, tenantId: "tenant-beta", actorId: "u-2" },
      canonicalPayload: payloadB,
      explicitReplayOnly: true,
      nowMs: 7_000,
    });
    expect(crossSessionReplay.kind).toBe("blocked");

    // A2-V24: Non-idempotent mutations (model.approve, deployment.create, prediction.predict, source.register)
    // do NOT use Idempotency-Key and disallow blind replay after timeout
    for (const op of [
      "model.approve",
      "deployment.create",
      "deployment.rollback",
      "source.register",
      "prediction.predict",
    ] as const) {
      expect(isIdempotentSubmissionOperation(op)).toBe(false);
      expect(getMutationPolicy(op).allowAutoRetry).toBe(false);
      const timeoutFailure: ApiFailure = {
        service: op === "prediction.predict" ? "prediction" : "management",
        status: null,
        code: "REQUEST_TIMEOUT",
        message: "Timed out",
        requestId: null,
        retryable: false,
        retryAfterSeconds: null,
        outcome: "unknown",
        isCursorError: false,
        causeKind: "timeout",
      };
      const classified = classifyMutationFailure(op, timeoutFailure, true);
      expect(classified.kind).toBe("ambiguous");
      if (classified.kind === "ambiguous") {
        expect(classified.canExplicitReplay).toBe(false);
      }
    }

    // A2-V25: HTTP 202 is classified as accepted_async (NOT completed!)
    const accepted = classifyMutationSuccess(
      {
        status: 202,
        requestId: "req-202",
        data: { job_id: "job-async-1", status_url: "/mgmt/api/v1/training/jobs/job-async-1" },
      },
      (d) => ({ jobId: d.job_id, statusUrl: d.status_url }),
    );
    expect(accepted.kind).toBe("accepted_async");
    if (accepted.kind === "accepted_async") {
      expect(accepted.jobId).toBe("job-async-1");
    }

    const completed = classifyMutationSuccess({
      status: 201,
      requestId: "req-201",
      data: { approval_id: "appr-1" },
    });
    expect(completed.kind).toBe("completed");
  });

  it("A2-V27: produces allowlisted sanitized diagnostics (redacting tokens/internal hosts) and renders explicit RoleHandoffCard with Operator CLI boundary", () => {
    const clean = buildSanitizedDiagnosticSummary({
      service: "management",
      operation: "dataset_build.submit",
      status: 409,
      code: "IDEMPOTENCY_CONFLICT",
      requestId: "req-conflict-1",
      resourceType: "dataset_build_job",
      resourceId: "build-9",
    });
    expect(clean.text).toContain("service=management");
    expect(clean.text).toContain("operation=dataset_build.submit");
    expect(clean.text).toContain("status=409");
    expect(clean.text).toContain("code=IDEMPOTENCY_CONFLICT");
    expect(clean.text).toContain("request_id=req-conflict-1");

    // Sensitive fields (bearer tokens, internal serving hosts, stack traces) are strictly redacted
    const redacted = buildSanitizedDiagnosticSummary({
      service: "management",
      requestId: "Bearer secret-jwt-token-xyz",
      resourceId: "http://ml-serving:8002/internal",
      recoveryGuidance: "Traceback (most recent call last): secret password=abc",
    });
    expect(redacted.text).not.toContain("secret-jwt-token-xyz");
    expect(redacted.text).not.toContain("ml-serving");
    expect(redacted.text).not.toContain("password=abc");
    expect(redacted.fields["request_id"]).toBe("[redacted]");

    // Missing request_id is never fabricated
    const fromFailure = buildDiagnosticFromApiFailure({
      service: "prediction",
      status: 503,
      code: "UNAVAILABLE",
      message: "Down",
      requestId: null,
      retryable: true,
      retryAfterSeconds: null,
      outcome: "unavailable",
      isCursorError: false,
      causeKind: "http_error",
    });
    expect(fromFailure.fields["request_id"]).toBe("none");

    // RoleHandoffCard: Operator CLI boundary (Technical Contract publication) never fabricates browser link
    const handoffHtml = renderToStaticMarkup(
      <RouterProvider initialPath="/studio">
        <RoleHandoffCard
          title="Publish Technical Contract"
          targetRoleLabel="Platform Operator"
          nextStepDescription="Publish the verified Technical Contract for the qualified model binding before deployment."
          resources={[{ kind: "model_binding", binding_id: "bind-ebm-1" }]}
          operatorCliOnly
          operatorCliHint="Run the authorized contract publication CLI for binding bind-ebm-1."
          requestId="req-bind-1"
        />
      </RouterProvider>,
    );
    expect(handoffHtml).toContain('data-testid="role-handoff-card-operator-cli-notice"');
    expect(handoffHtml).toContain("No browser API available for this step.");
    expect(handoffHtml).toContain("No notification has been sent and no credentials are transferred.");
    expect(handoffHtml).not.toContain('data-testid="role-handoff-card-link"');

    // Finding 06: Compact display summary truncates digest, whereas copyable reference preserves COMPLETE 64-char digest
    const fullManifestDigest = "abcdef0123456789".repeat(4);
    const fullContentDigest = "9876543210fedcba".repeat(4);
    const snapshotRef: RawSnapshotRef = {
      kind: "raw_snapshot",
      snapshot_id: "snap-fdc-ebm-01",
      manifest_digest: fullManifestDigest,
      content_digest: fullContentDigest,
    };
    const compact = formatResourceRefSummary(snapshotRef);
    expect(compact).toContain("…");
    expect(compact).not.toContain(fullManifestDigest);

    const copyableRef = formatCopyableResourceRef(snapshotRef);
    expect(copyableRef).toContain(`snapshot_id=snap-fdc-ebm-01`);
    expect(copyableRef).toContain(`manifest_digest=${fullManifestDigest}`);
    expect(copyableRef).toContain(`content_digest=${fullContentDigest}`);

    const copyableHandoff = buildCopyableRoleHandoffText({
      targetRoleLabel: "Dataset Engineer",
      resources: [snapshotRef],
      destinationUrl: "/studio?dataset=ebm-replay",
      requestId: "req-snap-1",
    });
    expect(copyableHandoff.valid).toBe(true);
    expect(copyableHandoff.text).toContain(`manifest_digest=${fullManifestDigest}`);
    expect(copyableHandoff.text).toContain(`content_digest=${fullContentDigest}`);
    expect(copyableHandoff.text).toContain("route=/studio?dataset=ebm-replay");

    // Invalid ref disables copyable handoff cleanly
    const invalidHandoff = buildCopyableRoleHandoffText({
      targetRoleLabel: "Reviewer",
      resources: [{ kind: "raw_snapshot", snapshot_id: "snap-bad", manifest_digest: "too-short" }],
    });
    expect(invalidHandoff).toEqual({ valid: false, text: null, invalidResourceCount: 1 });

    const invalidCardHtml = renderToStaticMarkup(
      <RouterProvider initialPath="/studio">
        <RoleHandoffCard
          title="Invalid Ref"
          targetRoleLabel="Reviewer"
          nextStepDescription="Should block copy."
          resources={[{ kind: "raw_snapshot", snapshot_id: "snap-bad", manifest_digest: "too-short" }]}
        />
      </RouterProvider>,
    );
    expect(invalidCardHtml).toContain('data-testid="role-handoff-card-invalid-ref-notice"');
    expect(invalidCardHtml).toMatch(/<button[^>]*disabled=""[^>]*data-testid="role-handoff-card-copy"/);
  });

  it("Finding 01: blocks repeated ordinary submit() and generic reset() after an unresolved non-idempotent ambiguous outcome until explicit recovery", async () => {
    const runtime = await createAuthedRuntime();
    const session = runtime.sessionManager.getSnapshot();
    const executeSpy = vi.fn<
      (payload: { binding_id: string }, ctx: MutationExecutionContext) => Promise<{
        status: number;
        data: { approval_id: string };
        requestId: string | null;
      }>
    >();

    // First attempt times out -> ambiguous outcome
    executeSpy.mockRejectedValueOnce(
      new TransportError({
        kind: "timeout",
        status: null,
        errorCode: "REQUEST_TIMEOUT",
        message: "Gateway timed out",
        requestId: null,
        contentType: null,
      }),
    );

    const controller = new SafeMutationController<{ binding_id: string }, { approval_id: string }>({
      session,
      queryCache: runtime.queryCache,
      service: "management",
      operation: "model.approve",
      executeRequest: executeSpy,
    });

    const first = await controller.submit({ binding_id: "bind-1" });
    expect(first?.kind).toBe("ambiguous");
    expect(controller.getSnapshot().requiresRecovery).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(1);

    // Repeated ordinary submit() MUST be blocked without issuing a duplicate backend call
    const second = await controller.submit({ binding_id: "bind-1" });
    expect(second).toMatchObject({
      kind: "rejected",
      failure: { code: "RECOVERY_REQUIRED" },
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    // Unresolved ambiguous state MUST remain preserved in snapshot
    expect(controller.getSnapshot().outcome.kind).toBe("ambiguous");

    // Generic reset() MUST NOT bypass recovery guard
    controller.reset();
    expect(controller.getSnapshot().requiresRecovery).toBe(true);
    expect(controller.getSnapshot().outcome.kind).toBe("ambiguous");

    // Empty abandoned_after_review note is rejected
    expect(controller.resolveAmbiguousOutcome({ kind: "abandoned_after_review", note: "   " })).toBe(
      false,
    );

    // Consumer supplies authoritative readback confirming approval WAS NOT applied -> unlocks!
    expect(controller.resolveAmbiguousOutcome({ kind: "confirmed_not_applied" })).toBe(true);
    expect(controller.getSnapshot().requiresRecovery).toBe(false);
    expect(controller.getSnapshot().outcome.kind).toBe("idle");

    // Now a fresh explicit submission is permitted
    executeSpy.mockResolvedValueOnce({
      status: 201,
      data: { approval_id: "appr-confirmed-1" },
      requestId: "req-appr-2",
    });
    const third = await controller.submit({ binding_id: "bind-1" });
    expect(third).toMatchObject({ kind: "completed", data: { approval_id: "appr-confirmed-1" } });
    expect(executeSpy).toHaveBeenCalledTimes(2);

    // Consumer reconciliation path when readback confirms mutation WAS applied
    executeSpy.mockRejectedValueOnce(
      new TransportError({
        kind: "network",
        status: null,
        errorCode: "NETWORK_ERROR",
        message: "Dropped",
        requestId: null,
        contentType: null,
      }),
    );
    await controller.submit({ binding_id: "bind-2" });
    expect(controller.getSnapshot().requiresRecovery).toBe(true);
    expect(
      controller.resolveAmbiguousOutcome({
        kind: "confirmed_applied",
        data: { approval_id: "appr-from-readback" },
        requestId: "req-readback-1",
      }),
    ).toBe(true);
    expect(controller.getSnapshot().outcome).toMatchObject({
      kind: "completed",
      status: null,
      data: { approval_id: "appr-from-readback" },
      reconciledFromReadback: true,
    });

    controller.dispose();
    runtime.dispose();
  });

  it("Finding 02: guarantees mutex release on serialization/circular errors, snapshots immutable payloads for replay, separates cache-invalidation errors from 202 success, and fences stale sessions/executions", async () => {
    const runtime = await createAuthedRuntime();
    const session = runtime.sessionManager.getSnapshot();

    // 1. Throwing serializer releases mutex so next call works
    let shouldThrowSerialize = true;
    const executeSpy = vi.fn<
      (payload: Record<string, unknown>, ctx: MutationExecutionContext) => Promise<{
        status: number;
        data: { job_id: string; status_url: string };
        requestId: string | null;
      }>
    >();

    const controller = new SafeMutationController<
      Record<string, unknown>,
      { job_id: string; status_url: string }
    >({
      session,
      queryCache: runtime.queryCache,
      service: "management",
      operation: "training.submit",
      serializePayload: (p) => {
        if (shouldThrowSerialize) {
          throw new Error("Serializer exploded");
        }
        return JSON.stringify(p);
      },
      executeRequest: executeSpy,
      extractAsyncHandle: (d) => ({ jobId: d.job_id, statusUrl: d.status_url }),
      invalidationTargets: [PROTECTED_RESOURCE_SCOPES.trainingJobs],
    });

    const serFail = await controller.submit({ epochs: 10 });
    expect(serFail).toMatchObject({
      kind: "rejected",
      failure: { code: "PAYLOAD_SERIALIZATION_FAILED" },
    });
    expect(controller.getSnapshot().busy).toBe(false);

    // 2. Circular payload releases mutex cleanly
    shouldThrowSerialize = false;
    const circular: Record<string, unknown> = { epochs: 10 };
    circular["self"] = circular;
    const circFail = await controller.submit(circular);
    expect(circFail).toMatchObject({
      kind: "rejected",
      failure: { code: "PAYLOAD_SERIALIZATION_FAILED" },
    });
    expect(controller.getSnapshot().busy).toBe(false);

    // 3. Caller mutates payload object after submit -> immutable snapshot preserves original payload & key on replay!
    const mutableDraft: Record<string, unknown> = { dataset: "ebm-v1", epochs: 5 };
    const seenContexts: MutationExecutionContext[] = [];
    const seenPayloads: Record<string, unknown>[] = [];
    executeSpy.mockImplementationOnce(async (payload, ctx) => {
      seenPayloads.push(structuredClone(payload));
      seenContexts.push(ctx);
      throw new TransportError({
        kind: "timeout",
        status: null,
        errorCode: "REQUEST_TIMEOUT",
        message: "Timeout",
        requestId: null,
        contentType: null,
      });
    });

    const submitPromise = controller.submit(mutableDraft);
    // Mutate caller's object synchronously right after calling submit()!
    mutableDraft["epochs"] = 9999;
    const ambig = await submitPromise;
    expect(ambig?.kind).toBe("ambiguous");
    expect(seenPayloads[0]).toEqual({ dataset: "ebm-v1", epochs: 5 });
    const firstKey = seenContexts[0]!.idempotencyKey;
    expect(firstKey).toBeTruthy();

    // Changing payload while ambiguous is blocked instead of silently discarding unresolved intent
    const changedAttempt = await controller.submit({ dataset: "ebm-v1", epochs: 9999 });
    expect(changedAttempt).toMatchObject({
      kind: "rejected",
      failure: { code: "AMBIGUOUS_INTENT_UNRESOLVED" },
    });
    expect(controller.getSnapshot().outcome.kind).toBe("ambiguous");

    // 4. Replay sends exact original snapshot & Idempotency-Key; HTTP 202 succeeds even if cache invalidation throws!
    const client = runtime.queryCache.getSnapshot().client;
    const invalidateSpy = vi
      .spyOn(client, "invalidateQueries")
      .mockRejectedValueOnce(new Error("Cache storage error"));

    executeSpy.mockImplementationOnce(async (payload, ctx) => {
      seenPayloads.push(structuredClone(payload));
      seenContexts.push(ctx);
      return {
        status: 202,
        data: { job_id: "job-202-ok", status_url: "/mgmt/api/v1/training/jobs/job-202-ok" },
        requestId: "req-202-ok",
      };
    });

    const replayRes = await controller.replayLastIntent();
    expect(seenContexts[1]!.idempotencyKey).toBe(firstKey);
    expect(seenPayloads[1]).toEqual({ dataset: "ebm-v1", epochs: 5 });
    expect(replayRes).toMatchObject({
      kind: "accepted_async",
      jobId: "job-202-ok",
      postProcessingError: "Cache invalidation warning: Cache storage error",
    });
    expect(controller.getSnapshot().requiresRecovery).toBe(false);
    invalidateSpy.mockRestore();

    // 5. Session invalidation mid-flight fences late response (returns null & does not pollute new session)
    let resolveInFlight!: (res: {
      status: number;
      data: { job_id: string; status_url: string };
      requestId: string | null;
    }) => void;
    executeSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    const latePromise = controller.submit({ dataset: "ebm-v1", epochs: 3 });
    expect(controller.getSnapshot().busy).toBe(true);
    await runtime.sessionManager.logout();
    controller.updateOptions({
      session: runtime.sessionManager.getSnapshot(),
      queryCache: runtime.queryCache,
      service: "management",
      operation: "training.submit",
      executeRequest: executeSpy,
    });
    resolveInFlight({
      status: 202,
      data: { job_id: "job-stale-epoch", status_url: "/mgmt/api/v1/training/jobs/job-stale-epoch" },
      requestId: "req-stale",
    });
    const lateResult = await latePromise;
    expect(lateResult).toBeNull();
    expect(controller.getSnapshot().outcome.kind).toBe("idle");

    controller.dispose();
    runtime.dispose();
  });

  it("F01-R1: rejects explicit Idempotency-Key reuse for changed payloads and preserves unresolved ambiguous intent across conflicts", async () => {
    const tracker = new IdempotentIntentTracker();
    const authority = { sessionEpoch: 1, tenantId: "tenant-alpha", actorId: "u-1" };
    const nowMs = 1_700_000_000_000;

    // 1. Fresh intent with explicit key K1 and payload P1
    const first = tracker.prepare({
      operation: "training.submit",
      authority,
      canonicalPayload: '{"epochs":5}',
      explicitKey: "key-explicit-1",
      nowMs,
    });
    expect(first.kind).toBe("fresh");
    if (first.kind !== "fresh") return;
    expect(first.intent.idempotencyKey).toBe("key-explicit-1");

    // 2. Reusing the SAME explicit key K1 with DIFFERENT serialized payload MUST be blocked!
    const reuseChanged = tracker.prepare({
      operation: "training.submit",
      authority,
      canonicalPayload: '{"epochs":10}',
      explicitKey: "key-explicit-1",
      nowMs: nowMs + 1000,
    });
    expect(reuseChanged).toMatchObject({
      kind: "blocked",
      code: "IDEMPOTENCY_KEY_REUSE_CONFLICT",
    });
    // Original intent remains intact for exact replay
    expect(tracker.currentIntent?.idempotencyKey).toBe("key-explicit-1");
    expect(tracker.currentIntent?.canonicalPayload).toBe('{"epochs":5}');

    // 3. Mark intent ambiguous -> reusing K1 with changed payload OR passing a different explicit key
    //    MUST block WITHOUT discarding the unresolved ambiguous intent!
    tracker.markAmbiguous();
    const reuseWhileAmbiguous = tracker.prepare({
      operation: "training.submit",
      authority,
      canonicalPayload: '{"epochs":99}',
      explicitKey: "key-explicit-1",
      nowMs: nowMs + 2000,
    });
    expect(reuseWhileAmbiguous).toMatchObject({
      kind: "blocked",
      code: "IDEMPOTENCY_KEY_REUSE_CONFLICT",
    });
    expect(tracker.hasAmbiguousIntent).toBe(true);
    expect(tracker.currentIntent?.idempotencyKey).toBe("key-explicit-1");

    const diffKeyWhileAmbiguous = tracker.prepare({
      operation: "training.submit",
      authority,
      canonicalPayload: '{"epochs":5}',
      explicitKey: "key-explicit-2",
      nowMs: nowMs + 2500,
    });
    expect(diffKeyWhileAmbiguous).toMatchObject({
      kind: "blocked",
      code: "AMBIGUOUS_INTENT_UNRESOLVED",
    });
    expect(tracker.hasAmbiguousIntent).toBe(true);

    // 4. Permitted exact replay with identical payload & key succeeds
    const exactReplay = tracker.prepare({
      operation: "training.submit",
      authority,
      canonicalPayload: '{"epochs":5}',
      explicitKey: "key-explicit-1",
      explicitReplayOnly: true,
      nowMs: nowMs + 3000,
    });
    expect(exactReplay).toMatchObject({
      kind: "replay",
      intent: { idempotencyKey: "key-explicit-1", canonicalPayload: '{"epochs":5}' },
    });

    // 5. After confirmation, reusing K1 for a different payload STILL blocks within the same session
    tracker.markConfirmed();
    const reuseAfterConfirm = tracker.prepare({
      operation: "training.submit",
      authority,
      canonicalPayload: '{"epochs":20}',
      explicitKey: "key-explicit-1",
      nowMs: nowMs + 4000,
    });
    expect(reuseAfterConfirm).toMatchObject({
      kind: "blocked",
      code: "IDEMPOTENCY_KEY_REUSE_CONFLICT",
    });

    // 6. In SafeMutationController: HTTP 409 IDEMPOTENCY_CONFLICT after an ambiguous outcome
    //    MUST preserve unresolved recovery info (`requiresRecovery=true`, `currentIntent` retained)
    //    while blocking blind replay (`canReplayLastIntent=false`).
    const runtime = await createAuthedRuntime();
    const session = runtime.sessionManager.getSnapshot();
    const executeSpy = vi.fn<
      (
        payload: { epochs: number },
        ctx: MutationExecutionContext,
      ) => Promise<{ status: number; data: { job_id: string }; requestId: string | null }>
    >();

    executeSpy
      .mockRejectedValueOnce(
        new TransportError({
          kind: "timeout",
          status: null,
          errorCode: "REQUEST_TIMEOUT",
          message: "Gateway timed out",
          requestId: "req-timeout-1",
          contentType: null,
        }),
      )
      .mockRejectedValueOnce(
        new TransportError({
          kind: "http_error",
          status: 409,
          errorCode: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency key conflict",
          requestId: "req-conflict-1",
          contentType: "application/json",
        }),
      );

    const controller = new SafeMutationController<{ epochs: number }, { job_id: string }>({
      session,
      queryCache: runtime.queryCache,
      service: "management",
      operation: "training.submit",
      executeRequest: executeSpy,
    });

    const firstOut = await controller.submit({ epochs: 5 });
    expect(firstOut?.kind).toBe("ambiguous");
    const originalKey = controller.getSnapshot().currentIntent?.idempotencyKey;
    expect(originalKey).toBeTruthy();

    const replayConflict = await controller.replayLastIntent();
    expect(replayConflict).toMatchObject({
      kind: "rejected",
      isIdempotencyConflict: true,
    });
    // Recovery information is preserved — NOT silently wiped!
    expect(controller.getSnapshot().requiresRecovery).toBe(true);
    expect(controller.getSnapshot().canReplayLastIntent).toBe(false);
    expect(controller.getSnapshot().currentIntent?.idempotencyKey).toBe(originalKey);

    // Further replay attempts with the conflicted key are blocked until explicit reconciliation
    const blockedRetry = await controller.replayLastIntent();
    expect(blockedRetry).toMatchObject({
      kind: "rejected",
      failure: { code: "AMBIGUOUS_INTENT_UNRESOLVED" },
    });
    expect(executeSpy).toHaveBeenCalledTimes(2);

    controller.dispose();
    runtime.dispose();
  });

  it("F02-R2: preserves HTTP 202 admission when extractAsyncHandle throws and reconciles async readback without fabricating HTTP status or completion", async () => {
    const runtime = await createAuthedRuntime();
    const session = runtime.sessionManager.getSnapshot();
    const executeSpy = vi.fn<
      (
        payload: { dataset: string },
        ctx: MutationExecutionContext,
      ) => Promise<{ status: number; data: { job_id: string; status_url: string }; requestId: string | null }>
    >();

    // 1. HTTP 202 followed by throwing extractAsyncHandle AND failing cache invalidation
    executeSpy.mockResolvedValueOnce({
      status: 202,
      data: { job_id: "job-202-extract-fail", status_url: "/mgmt/api/v1/training/jobs/job-202-extract-fail" },
      requestId: "req-202-extract",
    });

    const invalidateSpy = vi
      .spyOn(runtime.queryCache.client, "invalidateQueries")
      .mockRejectedValueOnce(new Error("Cache invalidation boom"));

    const controller = new SafeMutationController<
      { dataset: string },
      { job_id: string; status_url: string }
    >({
      session,
      queryCache: runtime.queryCache,
      service: "management",
      operation: "training.submit",
      executeRequest: executeSpy,
      extractAsyncHandle: () => {
        throw new Error("Unexpected response shape");
      },
      invalidationTargets: [PROTECTED_RESOURCE_SCOPES.trainingJobs],
    });

    const admitted = await controller.submit({ dataset: "ebm-v1" });
    expect(admitted).toMatchObject({
      kind: "accepted_async",
      status: 202,
      requestId: "req-202-extract",
      jobId: null,
      statusUrl: null,
      data: { job_id: "job-202-extract-fail" },
      responseInterpretationError:
        "Async handle extraction failed after HTTP 202 admission: Unexpected response shape",
      postProcessingError: "Cache invalidation warning: Cache invalidation boom",
    });
    expect(controller.getSnapshot().busy).toBe(false);
    expect(controller.getSnapshot().requiresRecovery).toBe(false);
    invalidateSpy.mockRestore();

    // 2. Ambiguous async submission -> readback confirms job exists:
    //    - MUST reject `confirmed_applied` (never classify admitted async job as `completed`!)
    //    - MUST accept `confirmed_accepted_async` with `status: null` (never invent 200/202!)
    //      while preserving recovery evidence and original failure requestId.
    executeSpy.mockRejectedValueOnce(
      new TransportError({
        kind: "timeout",
        status: null,
        errorCode: "REQUEST_TIMEOUT",
        message: "Timed out waiting for 202",
        requestId: "req-orig-ambig-202",
        contentType: null,
      }),
    );

    const ambig = await controller.submit({ dataset: "ebm-v2" });
    expect(ambig?.kind).toBe("ambiguous");
    expect(controller.getSnapshot().requiresRecovery).toBe(true);

    // Refuses to falsely mark an async job operation as `completed`
    expect(
      controller.resolveAmbiguousOutcome({
        kind: "confirmed_applied",
        data: { job_id: "job-readback-1", status_url: "/mgmt/api/v1/training/jobs/job-readback-1" },
      }),
    ).toBe(false);
    expect(controller.getSnapshot().requiresRecovery).toBe(true);
    expect(controller.getSnapshot().outcome.kind).toBe("ambiguous");

    // Accepts `confirmed_accepted_async` without fabricating HTTP status
    expect(
      controller.resolveAmbiguousOutcome({
        kind: "confirmed_accepted_async",
        data: { job_id: "job-readback-1", status_url: "/mgmt/api/v1/training/jobs/job-readback-1" },
        jobId: "job-readback-1",
        statusUrl: "/mgmt/api/v1/training/jobs/job-readback-1",
        requestId: "req-readback-check",
        note: "Observed QUEUED job via GET /training/jobs readback",
      }),
    ).toBe(true);

    expect(controller.getSnapshot().requiresRecovery).toBe(false);
    expect(controller.getSnapshot().outcome).toMatchObject({
      kind: "accepted_async",
      status: null,
      jobId: "job-readback-1",
      statusUrl: "/mgmt/api/v1/training/jobs/job-readback-1",
      requestId: "req-readback-check",
      originalFailureRequestId: "req-orig-ambig-202",
      reconciledFromReadback: true,
      recoveryNote: "Observed QUEUED job via GET /training/jobs readback",
    });

    controller.dispose();
    runtime.dispose();
  });
});
