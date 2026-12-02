import { describe, expect, it } from "vitest";

import { ManagementApiClient } from "../src/api/management/client";
import { PredictionApiClient } from "../src/api/prediction/client";
import {
  resolveTrustedEndpointDetailUrl,
  resolveTrustedPredictUrl,
  resolveTrustedTrainingJobStatusUrl,
  UrlResolutionError,
} from "../src/api/transport/urlResolver";
import { validateReturnTo } from "../src/shared/auth/returnTo";
import { SessionManager } from "../src/shared/auth/sessionManager";
import { evaluatePredictionSubmissionGuard } from "../src/shared/prediction/provenance";
import { executeReadWithRetry } from "../src/shared/retry/retryPolicy";
import {
  computeRemainingObservationMs,
  evaluateTrainingPollDecision,
  isNonterminalTrainingJobState,
  isTerminalTrainingJobState,
  NONTERMINAL_TRAINING_JOB_STATES,
  TERMINAL_TRAINING_JOB_STATES,
} from "../src/shared/training/jobPolling";

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-unit-1", ...headers },
  });
}

describe("FE03-V16 / V31 / V32–V35 / V38: Operation URLs, typed clients, training polling, and spike returnTo", () => {
  it("validates exact advertised detail_url, predict_url, and status_url and rejects untrusted destinations (FE03-V16)", () => {
    expect(
      resolveTrustedEndpointDetailUrl(
        "/gateway/api/v1/prediction/endpoints/synthetic-mlp",
        "synthetic-mlp",
        undefined,
        ORIGIN,
      ),
    ).toBe("/gateway/api/v1/prediction/endpoints/synthetic-mlp");

    expect(
      resolveTrustedPredictUrl("/gateway/api/v1/prediction/predict", undefined, ORIGIN),
    ).toBe("/gateway/api/v1/prediction/predict");

    expect(
      resolveTrustedTrainingJobStatusUrl(
        "/mgmt/api/v1/training/jobs/job-123",
        "job-123",
        undefined,
        ORIGIN,
      ),
    ).toBe("/mgmt/api/v1/training/jobs/job-123");

    // Wrong service prefix, cross-origin, traversal, query injection, identity mismatch rejected
    for (const bad of [
      "/mgmt/api/v1/prediction/endpoints/synthetic-mlp",
      "https://evil.example/gateway/api/v1/prediction/endpoints/synthetic-mlp",
      "/gateway/api/v1/prediction/endpoints/other-ep",
      "/gateway/api/v1/prediction/endpoints/synthetic-mlp?foo=1",
      "/gateway/api/v1/prediction/endpoints/..%2fsynthetic-mlp",
    ]) {
      expect(() =>
        resolveTrustedEndpointDetailUrl(bad, "synthetic-mlp", undefined, ORIGIN),
      ).toThrow(UrlResolutionError);
    }

    for (const bad of [
      "/mgmt/api/v1/prediction/predict",
      "/gateway/api/v1/prediction/other",
      "/gateway/api/v1/prediction/predict?x=1",
    ]) {
      expect(() => resolveTrustedPredictUrl(bad, undefined, ORIGIN)).toThrow(UrlResolutionError);
    }

    for (const bad of [
      "/gateway/api/v1/training/jobs/job-123",
      "/mgmt/api/v1/training/jobs/other-job",
      "/mgmt/api/v1/training/jobs/job-123/cancel",
      "/mgmt/api/v1/training/jobs/job-123?x=1",
    ]) {
      expect(() =>
        resolveTrustedTrainingJobStatusUrl(bad, "job-123", undefined, ORIGIN),
      ).toThrow(UrlResolutionError);
    }
  });

  it("PredictionApiClient.getEndpointDetail/predict and ManagementApiClient.getTrainingJob enforce identity, exact body, and zero auto-retry (FE03-V16 / V31)", async () => {
    let predictCalls = 0;
    let lastPredictBody: string | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        return jsonRes({ access_token: "tok-c1", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        return jsonRes({
          user_id: "u1",
          tenant_id: "t1",
          username: "alice",
          permissions: ["ml.predict", "ml.train"],
        });
      }
      if (url === "/gateway/api/v1/prediction/endpoints/synthetic-mlp") {
        return jsonRes({
          endpoint_id: "synthetic-mlp",
          display_name: "Synthetic MLP",
          purpose: "Test",
          registered_model: "nn",
          model_version: "1",
          generation: 1,
          route_revision: 1,
          route_state: "active",
          readiness: "unknown",
          contract_status: "incomplete",
          input_schema_version: "1",
          detail_url: "/gateway/api/v1/prediction/endpoints/synthetic-mlp",
          observed_at: 1700000000,
          deployment_id: "dep-1",
          model_binding_id: "bind-1",
          request_example: null,
          manifest_digest: "a".repeat(64),
          contract_digest: null,
          usage_revision: null,
          usage: null,
          contract: null,
          predict_url: "/gateway/api/v1/prediction/predict",
        });
      }
      if (url === "/gateway/api/v1/prediction/predict") {
        predictCalls += 1;
        lastPredictBody = typeof init?.body === "string" ? init.body : undefined;
        if (predictCalls === 1) {
          return jsonRes(
            { code: "DEPENDENCY_UNAVAILABLE", message: "transient", request_id: "r-503", retryable: true },
            503,
            { "X-Request-ID": "r-503" },
          );
        }
        return jsonRes({
          predictions: [{ class_id: 1, label: "positive", score: 0.9, score_kind: "uncalibrated_softmax" }],
          provenance: {
            endpoint_id: "synthetic-mlp",
            deployment_id: "dep-1",
            generation: 1,
            registered_model: "nn",
            model_version: "1",
            input_schema_version: "1",
            spec_digest: "b".repeat(64),
            manifest_digest: "a".repeat(64),
            pod_uid: "",
          },
          request_id: "r-200",
        });
      }
      if (url === "/mgmt/api/v1/training/jobs/job-1") {
        return jsonRes({
          job_id: "job-1",
          state: "RUNNING",
          phase: "TRAINING",
          revision: 2,
          attempt_id: "att-1",
          created_at: 1700000000,
          error_code: null,
          model_binding_id: null,
          retry_of_job_id: null,
          status_url: "/mgmt/api/v1/training/jobs/job-1",
        });
      }
      return new Response(null, { status: 404 });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const predClient = new PredictionApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    const mgmtClient = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });

    await session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" });

    const detail = await predClient.getEndpointDetail("synthetic-mlp", {
      advertisedUrl: "/gateway/api/v1/prediction/endpoints/synthetic-mlp",
    });
    expect(detail.data.endpoint_id).toBe("synthetic-mlp");

    // 503 on predict MUST NOT auto-retry (exact 1 call)
    const exactBody = JSON.stringify({ endpoint_id: "synthetic-mlp", schema_version: "1", instances: [] });
    await expect(
      predClient.predict(exactBody, { advertisedUrl: detail.data.predict_url }),
    ).rejects.toMatchObject({ status: 503 });
    expect(predictCalls).toBe(1);
    expect(lastPredictBody).toBe(exactBody);

    // Explicit second submission executes normally
    const okPred = await predClient.predict(exactBody, { advertisedUrl: detail.data.predict_url });
    expect(okPred.data.provenance.endpoint_id).toBe("synthetic-mlp");
    expect(predictCalls).toBe(2);

    // Training job detail read validates status_url
    const jobRes = await mgmtClient.getTrainingJob("job-1", {
      advertisedUrl: "/mgmt/api/v1/training/jobs/job-1",
    });
    expect(jobRes.data.state).toBe("RUNNING");
    expect(jobRes.data.status_url).toBe("/mgmt/api/v1/training/jobs/job-1");

    session.dispose();
  });

  it("classifies authoritative Training Job states and enforces bounded polling stop conditions without cancelling backend jobs (FE03-V32–V35)", () => {
    for (const s of TERMINAL_TRAINING_JOB_STATES) {
      expect(isTerminalTrainingJobState(s)).toBe(true);
      expect(isNonterminalTrainingJobState(s)).toBe(false);
    }
    for (const s of NONTERMINAL_TRAINING_JOB_STATES) {
      expect(isTerminalTrainingJobState(s)).toBe(false);
      expect(isNonterminalTrainingJobState(s)).toBe(true);
    }

    // Nonterminal states (including RETRY_WAIT, NEEDS_RECONCILIATION, CANCEL_REQUESTED) continue polling
    for (const state of ["ACCEPTED", "QUEUED", "RUNNING", "RETRY_WAIT", "NEEDS_RECONCILIATION", "CANCEL_REQUESTED"]) {
      const dec = evaluateTrainingPollDecision({
        observing: true,
        sessionActive: true,
        latestState: state,
        latestFailure: null,
        elapsedObservationMs: 1_000,
      });
      expect(dec.continuePolling).toBe(true);
    }

    // Terminal state stops polling
    expect(
      evaluateTrainingPollDecision({
        observing: true,
        sessionActive: true,
        latestState: "SUCCEEDED",
        latestFailure: null,
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: false, reason: "terminal_state" });

    // Observation budget exhaustion stops cleanly (local stop, not job failure)
    expect(
      evaluateTrainingPollDecision({
        observing: true,
        sessionActive: true,
        latestState: "RUNNING",
        latestFailure: null,
        elapsedObservationMs: 120_000,
      }),
    ).toEqual({ continuePolling: false, reason: "observation_budget_elapsed" });

    // Stop observing stops without cancel
    expect(
      evaluateTrainingPollDecision({
        observing: false,
        sessionActive: true,
        latestState: "RUNNING",
        latestFailure: null,
        elapsedObservationMs: 500,
      }),
    ).toEqual({ continuePolling: false, reason: "user_stopped" });

    // 403 / 401 / 404 stops polling
    expect(
      evaluateTrainingPollDecision({
        observing: true,
        sessionActive: true,
        latestState: null,
        latestFailure: {
          service: "management",
          status: 403,
          code: "FORBIDDEN",
          message: "denied",
          requestId: "r1",
          retryable: false,
          retryAfterSeconds: null,
          outcome: "rejected",
          isCursorError: false,
          causeKind: "http_error",
        },
        elapsedObservationMs: 500,
      }),
    ).toEqual({ continuePolling: false, reason: "auth_or_access_denied" });
  });

  it("permits safe FE-PR03 spike returnTo deep-links and rejects unsafe params (FE03-V38)", () => {
    expect(validateReturnTo("/spike?endpoint=synthetic-mlp", undefined, ORIGIN)).toBe(
      "/spike?endpoint=synthetic-mlp",
    );
    expect(validateReturnTo("/spike?job=job-123", undefined, ORIGIN)).toBe("/spike?job=job-123");
    expect(validateReturnTo("/spike?endpoint=../evil", undefined, ORIGIN)).toBeNull();
    expect(validateReturnTo("/spike?token=secret", undefined, ORIGIN)).toBeNull();
  });

  it("rejects malformed endpointId and jobId BEFORE fallback URL construction or attaching credentials (F07-A)", async () => {
    let protectedFetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        return jsonRes({ access_token: "tok-id-guard", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        return jsonRes({
          user_id: "u1",
          tenant_id: "t1",
          username: "alice",
          permissions: ["ml.predict", "ml.train"],
        });
      }
      protectedFetchCalls += 1;
      return new Response(null, { status: 500 });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const predClient = new PredictionApiClient({
      origin: ORIGIN,
      sessionManager: session,
      fetchImpl: mockFetch,
    });
    const mgmtClient = new ManagementApiClient({
      origin: ORIGIN,
      sessionManager: session,
      fetchImpl: mockFetch,
    });
    await session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" });

    for (const badEndpoint of [
      "../admin",
      "ep/subpath",
      "ep?foo=bar",
      "ep#frag",
      "ep%2fsub",
      "UPPERCASE",
      "",
    ]) {
      await expect(predClient.getEndpointDetail(badEndpoint)).rejects.toThrow(UrlResolutionError);
    }

    for (const badJob of [
      "../secret",
      "job/cancel",
      "job?x=1",
      "job#hash",
      "job%2fcancel",
      "job with space",
      "",
    ]) {
      await expect(mgmtClient.getTrainingJob(badJob)).rejects.toThrow(UrlResolutionError);
    }

    // Credentials were never attached and zero protected requests were sent.
    expect(protectedFetchCalls).toBe(0);
    session.dispose();
  });

  it("enforces Prediction capability gate, stale-contract locks, and ordinary detail-refresh failure blocking (F04-A / F04-C)", () => {
    const base = {
      capabilityGate: "available" as const,
      contractComplete: true,
      detailKey: "synthetic-mlp:1:digest-a",
      draftKey: "synthetic-mlp:1:digest-a",
      staleState: "fresh" as const,
      detailRefreshing: false,
      detailFailed: false,
      schemaSupported: true,
      draftCanSubmit: true,
      hasSerializedBody: true,
      submitting: false,
    };

    expect(evaluatePredictionSubmissionGuard(base).allowed).toBe(true);

    // F04-C: Capability unavailable/denied/missing/loading blocks submission
    for (const gate of ["loading", "missing", "denied", "unavailable"] as const) {
      expect(evaluatePredictionSubmissionGuard({ ...base, capabilityGate: gate }).allowed).toBe(false);
    }

    // F04-A: Provenance mismatch states block submission until refresh succeeds & user acknowledges
    for (const staleState of ["refreshing", "refresh_failed", "awaiting_review"] as const) {
      expect(evaluatePredictionSubmissionGuard({ ...base, staleState }).allowed).toBe(false);
    }
    expect(evaluatePredictionSubmissionGuard({ ...base, detailRefreshing: true }).allowed).toBe(false);
    // F04-A: Ordinary detail refetch failure blocks submission even when cached detail remains and staleState is fresh
    const failedDetailRes = evaluatePredictionSubmissionGuard({ ...base, detailFailed: true });
    expect(failedDetailRes.allowed).toBe(false);
    expect(failedDetailRes.reason).toContain("detail retrieval failed");
    expect(
      evaluatePredictionSubmissionGuard({ ...base, draftKey: "synthetic-mlp:0:old" }).allowed,
    ).toBe(false);
  });

  it("enforces local observation budget across Retry-After, in-flight reads, and immediate Stop cancellation without /cancel (F06-A / F06-B)", async () => {
    // Retry-After exceeding remaining budget stops with observation_budget_elapsed (never clamps early)
    const retryAfterOverBudget = evaluateTrainingPollDecision({
      observing: true,
      sessionActive: true,
      latestState: "RUNNING",
      latestFailure: {
        service: "management",
        status: 429,
        code: "RATE_LIMITED",
        message: "slow down",
        requestId: "r-429",
        retryable: true,
        retryAfterSeconds: 30,
        outcome: "unavailable",
        isCursorError: false,
        causeKind: "http_error",
      },
      elapsedObservationMs: 110_000,
      options: { intervalMs: 1_500, maxObservationMs: 120_000 },
    });
    expect(retryAfterOverBudget).toEqual({
      continuePolling: false,
      reason: "observation_budget_elapsed",
    });

    // Remaining observation budget helper clamps at 0
    expect(computeRemainingObservationMs(1_000, 5_000, 4_200)).toBe(1_800);
    expect(computeRemainingObservationMs(1_000, 5_000, 9_000)).toBe(0);

    // In-flight status read is aborted immediately when Stop Observing cancels AbortController (F06-A)
    const stopController = new AbortController();
    let observedAbort = false;
    const stopPromise = executeReadWithRetry(
      (_attempt, ctx) =>
        new Promise<string>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            observedAbort = true;
            reject(new Error("aborted"));
          });
        }),
      { service: "management", signal: stopController.signal, maxTotalElapsedMs: 5_000 },
    );
    stopController.abort();
    await expect(stopPromise).rejects.toMatchObject({ kind: "aborted" });
    expect(observedAbort).toBe(true);

    // Tight remaining observation budget aborts an in-flight slow status read (F06-B)
    let budgetAbort = false;
    const budgetPromise = executeReadWithRetry(
      (_attempt, ctx) =>
        new Promise<string>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            budgetAbort = true;
            reject(new Error("deadline"));
          });
        }),
      { service: "management", maxTotalElapsedMs: 40 },
    );
    await expect(budgetPromise).rejects.toMatchObject({
      kind: "timeout",
      errorCode: "RETRY_DEADLINE_EXCEEDED",
    });
    expect(budgetAbort).toBe(true);
  });
});
