import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RouterProvider } from "../src/app/router";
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
} from "../src/shared/mutation/mutationSafety";
import { TRAINING_IDEMPOTENCY_RETENTION_MS } from "../src/shared/retry/retryPolicy";
import { ResourcePicker } from "../src/shared/ui/ResourcePicker";
import { RoleHandoffCard } from "../src/shared/ui/RoleHandoffCard";
import {
  buildValidatedHandoffUrl,
  evaluateHandoffReadback,
  formatResourceRefSummary,
  isValidImmutableResourceRef,
  parseUnverifiedContextParams,
  type DatasetVersionRef,
  type RawSnapshotRef,
} from "../src/shared/workflow/contextHandoff";

const ORIGIN = "http://127.0.0.1:8080";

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

    // A2-V20: URL context is always unverified; stale/missing or incompatible readback fails closed
    const parsedCtx = parseUnverifiedContextParams("?dataset=latest&job=job-123");
    expect(parsedCtx.requiresReadbackVerification).toBe(true);
    expect(parsedCtx.dataset).toBeNull();
    expect(parsedCtx.rejectedKeys).toEqual(["dataset"]);
    expect(parsedCtx.job).toBe("job-123");

    expect(
      evaluateHandoffReadback({
        requestedId: "ds-deleted",
        isPending: false,
        detail: null,
        failureStatus: 404,
      }),
    ).toMatchObject({ status: "stale_or_missing" });

    expect(
      evaluateHandoffReadback({
        requestedId: "ds-wrong-schema",
        isPending: false,
        detail: { schema_version: "mlp-v1" },
        failureStatus: null,
        checkCompatible: (d) => ({
          compatible: d.schema_version === "ebm-v1",
          reason: "Dataset schema does not match EBM recipe requirement.",
        }),
      }),
    ).toEqual({
      status: "incompatible",
      reason: "Dataset schema does not match EBM recipe requirement.",
    });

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

    // A2-V23: Changed payload NEVER reuses the old Idempotency-Key
    const changed = tracker.prepare({
      operation: "training.submit",
      authority: authEpoch1,
      canonicalPayload: payloadB,
      nowMs: 6_000,
    });
    expect(changed.kind).toBe("fresh");
    if (changed.kind === "fresh") {
      expect(changed.replacedChangedIntent).toBe(true);
      expect(changed.intent.idempotencyKey).not.toBe(originalKey);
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
  });
});
