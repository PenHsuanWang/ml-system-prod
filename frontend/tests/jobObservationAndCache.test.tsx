import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import { TransportError } from "../src/api/transport/httpClient";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { TrainingJobPollingPanel } from "../src/features/integration-spike/TrainingJobPollingPanel";
import type { ApiFailure } from "../src/shared/errors/apiFailure";
import {
  appendObservationTimeline,
  classifyObservationState,
  DATASET_BUILD_OBSERVATION_POLICY,
  DEPLOYMENT_OBSERVATION_POLICY,
  evaluateBoundedObservationDecision,
  INGESTION_JOB_OBSERVATION_POLICY,
  resolveObservationVisibility,
  TRAINING_JOB_OBSERVATION_POLICY,
  type TrainingJobObservable,
} from "../src/shared/observation/jobObservation";
import {
  BoundedJobObservationController,
  type BoundedStatusReadResult,
} from "../src/shared/observation/useBoundedJobObservation";
import {
  buildProtectedResourcePrefix,
  buildScopedProtectedQueryKey,
  invalidateProtectedScopes,
  PROTECTED_RESOURCE_SCOPES,
  purgeProtectedQueryOnAuthLoss,
  resolveProtectedQueryViewState,
} from "../src/shared/query/queryConventions";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";
import { evaluateTrainingPollDecision } from "../src/shared/training/jobPolling";

const ORIGIN = "http://127.0.0.1:8080";

function makeFailure(
  status: number | null,
  overrides: Partial<ApiFailure> = {},
): ApiFailure {
  return {
    service: "management",
    status,
    code: status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : "SERVICE_UNAVAILABLE",
    message: status === 403 ? "Denied" : status === 404 ? "Not found" : "Unavailable",
    requestId: "req-obs-1",
    retryable: status === 503 || status === 429,
    retryAfterSeconds: null,
    outcome: status === 503 || status === 429 ? "unavailable" : "rejected",
    isCursorError: false,
    causeKind: "http_error",
    ...overrides,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-obs-ssr" },
  });
}

async function createAuthedRuntime(username = "alpha_trainer", tenantId = "tenant-alpha") {
  const runtime = createFrontendRuntime({
    origin: ORIGIN,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/identity/login")) {
        return jsonRes({ access_token: "tok-obs-test", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/identity/me")) {
        return jsonRes({
          user_id: `u-${username}`,
          tenant_id: tenantId,
          username,
          permissions: ["ml.train", "ml.dataset.read"],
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
    { tenant_id: tenantId, username, password: "synthetic-password-123" },
    { requireDiscoveredIdentity: true },
  );
  return runtime;
}

describe("FE05-T01 / T02: Generic bounded job observation, domain policies, auth-loss fix, and cache conventions", () => {
  it("A2-V01 / A2-V02: preserves Training polling and classifies Ingestion, Dataset Build, and Deployment states accurately without a universal enum", () => {
    // Training: SUCCEEDED terminal, RETRY_WAIT/NEEDS_RECONCILIATION nonterminal, cancel supported
    expect(TRAINING_JOB_OBSERVATION_POLICY.supportsCancellation).toBe(true);
    expect(classifyObservationState(TRAINING_JOB_OBSERVATION_POLICY, "SUCCEEDED")).toBe("terminal");
    expect(classifyObservationState(TRAINING_JOB_OBSERVATION_POLICY, "RETRY_WAIT")).toBe(
      "nonterminal",
    );
    expect(classifyObservationState(TRAINING_JOB_OBSERVATION_POLICY, "PUBLISHED")).toBe("unknown");

    // Existing Training delegate preserved
    expect(
      evaluateTrainingPollDecision({
        observing: true,
        sessionActive: true,
        latestState: "RUNNING",
        latestFailure: null,
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: true, nextDelayMs: 1_500 });

    // Ingestion: PUBLISHED is terminal (NOT SUCCEEDED!), PUBLISHING is nonterminal, cancel supported
    expect(INGESTION_JOB_OBSERVATION_POLICY.supportsCancellation).toBe(true);
    expect(classifyObservationState(INGESTION_JOB_OBSERVATION_POLICY, "PUBLISHED")).toBe("terminal");
    expect(classifyObservationState(INGESTION_JOB_OBSERVATION_POLICY, "PUBLISHING")).toBe(
      "nonterminal",
    );
    expect(classifyObservationState(INGESTION_JOB_OBSERVATION_POLICY, "SUCCEEDED")).toBe("unknown");
    expect(
      INGESTION_JOB_OBSERVATION_POLICY.isResultAvailable!({
        job_id: "ing-1",
        state: "PUBLISHING",
        revision: 2,
      }),
    ).toBe(false);
    expect(
      INGESTION_JOB_OBSERVATION_POLICY.isResultAvailable!({
        job_id: "ing-1",
        state: "PUBLISHED",
        revision: 3,
      }),
    ).toBe(true);

    // Dataset Build: SUCCEEDED/FAILED terminal, QUEUED/RUNNING nonterminal, cancel NOT supported
    expect(DATASET_BUILD_OBSERVATION_POLICY.supportsCancellation).toBe(false);
    expect(classifyObservationState(DATASET_BUILD_OBSERVATION_POLICY, "SUCCEEDED")).toBe("terminal");
    expect(classifyObservationState(DATASET_BUILD_OBSERVATION_POLICY, "CANCELLED")).toBe("unknown");

    // Deployment: ACTIVE/RETIRED/FAILED settled, ACTIVATING/RECONCILING/RETIRING nonterminal, cancel NOT supported
    expect(DEPLOYMENT_OBSERVATION_POLICY.supportsCancellation).toBe(false);
    expect(classifyObservationState(DEPLOYMENT_OBSERVATION_POLICY, "ACTIVE")).toBe("terminal");
    expect(classifyObservationState(DEPLOYMENT_OBSERVATION_POLICY, "ACTIVATING")).toBe(
      "nonterminal",
    );
    expect(
      DEPLOYMENT_OBSERVATION_POLICY.isResultAvailable!({
        deployment_id: "dep-1",
        state: "ACTIVE",
        generation: 2,
        route_revision: 5,
        routed: true,
      }),
    ).toBe(true);

    // Unknown state stops fail-closed
    expect(
      evaluateBoundedObservationDecision({
        policy: DATASET_BUILD_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: "UNEXPECTED_FUTURE_STATE",
        latestFailure: null,
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: false, reason: "unknown_state" });
  });

  it("A2-V03 / A2-V04 / A2-V05 / A2-V07: stops on observation budget, respects Retry-After >= remaining, and stops on session end", () => {
    // A2-V04: budget exhausted stops cleanly without cancelling backend job
    expect(
      evaluateBoundedObservationDecision({
        policy: INGESTION_JOB_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: "ACQUIRING",
        latestFailure: null,
        elapsedObservationMs: 120_000,
      }),
    ).toEqual({ continuePolling: false, reason: "observation_budget_elapsed" });

    // A2-V05: Retry-After exceeds remaining budget -> no unsafe extra retry
    expect(
      evaluateBoundedObservationDecision({
        policy: DATASET_BUILD_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: "RUNNING",
        latestFailure: makeFailure(429, { retryAfterSeconds: 15 }),
        elapsedObservationMs: 110_000,
        options: { intervalMs: 1_500, maxObservationMs: 120_000 },
      }),
    ).toEqual({ continuePolling: false, reason: "observation_budget_elapsed" });

    // Retry-After within budget is honored verbatim (never shortened)
    expect(
      evaluateBoundedObservationDecision({
        policy: DATASET_BUILD_OBSERVATION_POLICY,
        observing: true,
        sessionActive: true,
        latestState: "RUNNING",
        latestFailure: makeFailure(429, { retryAfterSeconds: 5 }),
        elapsedObservationMs: 10_000,
        options: { intervalMs: 1_500, maxObservationMs: 120_000 },
      }),
    ).toEqual({ continuePolling: true, nextDelayMs: 5_000 });

    // A2-V07: session ended stops polling immediately
    expect(
      evaluateBoundedObservationDecision({
        policy: TRAINING_JOB_OBSERVATION_POLICY,
        observing: true,
        sessionActive: false,
        latestState: "RUNNING",
        latestFailure: null,
        elapsedObservationMs: 1_000,
      }),
    ).toEqual({ continuePolling: false, reason: "session_ended" });
  });

  it("A2-V06: prevents timeline merging across resource IDs or attempts and rejects stale mismatched resource responses", () => {
    const t1 = appendObservationTimeline(
      [],
      { job_id: "job-1", state: "QUEUED", phase: "queued", revision: 1, attempt_id: "att-1" },
      TRAINING_JOB_OBSERVATION_POLICY,
      "2026-12-02T10:00:00Z",
    );
    const t2 = appendObservationTimeline(
      t1,
      { job_id: "job-1", state: "RUNNING", phase: "training", revision: 2, attempt_id: "att-1" },
      TRAINING_JOB_OBSERVATION_POLICY,
      "2026-12-02T10:00:05Z",
    );
    expect(t2).toHaveLength(2);

    // Different attempt ID resets history instead of merging
    const tNewAttempt = appendObservationTimeline(
      t2,
      { job_id: "job-1", state: "RUNNING", phase: "training", revision: 3, attempt_id: "att-2" },
      TRAINING_JOB_OBSERVATION_POLICY,
      "2026-12-02T10:00:10Z",
    );
    expect(tNewAttempt).toHaveLength(1);
    expect(tNewAttempt[0]?.attemptId).toBe("att-2");

    // Different resource ID resets history and resolveObservationVisibility rejects mismatched detail
    const tOtherJob = appendObservationTimeline(
      t2,
      { job_id: "job-2", state: "QUEUED", phase: "queued", revision: 1, attempt_id: "att-9" },
      TRAINING_JOB_OBSERVATION_POLICY,
      "2026-12-02T10:00:12Z",
    );
    expect(tOtherJob).toHaveLength(1);
    expect(tOtherJob[0]?.resourceId).toBe("job-2");

    const mismatched = resolveObservationVisibility({
      resourceId: "job-2",
      detail: {
        job_id: "job-1",
        state: "RUNNING",
        phase: "training",
        revision: 2,
        attempt_id: "att-1",
      },
      failure: null,
      stopReason: null,
      policy: TRAINING_JOB_OBSERVATION_POLICY,
    });
    expect(mismatched.visibleDetail).toBeNull();
  });

  it("A2-V08: suppresses previously cached Training Job detail, summary, and timeline after 403/404 authorization or visibility loss", async () => {
    const runtime = await createAuthedRuntime();
    const session = runtime.sessionManager.getSnapshot();
    const principal = session.principal!;
    const queryClient = runtime.queryCache.getSnapshot().client;

    const jobKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "management",
      "training-job-detail",
      ["job-secret-77"],
    );

    // 1. Seed previously successful protected job detail into QueryClient
    queryClient.setQueryData(jobKey, {
      status: 200,
      requestId: "req-job-ok",
      data: {
        job_id: "job-secret-77",
        state: "RUNNING",
        phase: "training",
        revision: 4,
        attempt_id: "att-secret-1",
        model_binding_id: "bind-secret-99",
        error_code: null,
        status_url: "/mgmt/api/v1/training/jobs/job-secret-77",
      },
    });

    const summary = {
      job_id: "job-secret-77",
      state: "RUNNING",
      phase: "training",
      revision: 4,
      attempt_id: "att-secret-1",
      spec_digest: "sha256:aaa",
      created_at: 1700000000,
      deadline: 1700009999,
      model_binding_id: "bind-secret-99",
      error_code: null,
    };

    // Baseline: renders detail while authorized
    const okHtml = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <TrainingJobPollingPanel
          runtime={runtime}
          session={session}
          jobId="job-secret-77"
          summary={summary}
        />
      </QueryClientProvider>,
    );
    expect(okHtml).toContain('data-testid="job-detail-view"');
    expect(okHtml).toContain("bind-secret-99");
    expect(okHtml).toContain("1700009999");

    // 2. Subsequent poll returns 403 Forbidden (authorization revoked) while TanStack Query still holds old data
    await queryClient
      .fetchQuery({
        queryKey: jobKey,
        queryFn: async () => {
          throw new TransportError({
            kind: "http_error",
            status: 403,
            errorCode: "FORBIDDEN",
            message: "Access revoked",
            requestId: "req-job-403",
            contentType: "application/json",
          });
        },
      })
      .catch(() => undefined);

    const revokedHtml = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <TrainingJobPollingPanel
          runtime={runtime}
          session={session}
          jobId="job-secret-77"
          summary={summary}
        />
      </QueryClientProvider>,
    );
    expect(revokedHtml).toContain('data-testid="job-detail-error"');
    expect(revokedHtml).toContain("Job Access Restricted");
    expect(revokedHtml).not.toContain('data-testid="job-detail-view"');
    expect(revokedHtml).not.toContain("bind-secret-99");
    expect(revokedHtml).not.toContain("1700009999");

    // 3. Subsequent poll returns 404 Not Found (resource visibility lost) -> also suppresses cached protected data
    await queryClient
      .fetchQuery({
        queryKey: jobKey,
        queryFn: async () => {
          throw new TransportError({
            kind: "http_error",
            status: 404,
            errorCode: "NOT_FOUND",
            message: "Invisible",
            requestId: "req-job-404",
            contentType: "application/json",
          });
        },
      })
      .catch(() => undefined);

    const notFoundHtml = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <TrainingJobPollingPanel
          runtime={runtime}
          session={session}
          jobId="job-secret-77"
          summary={summary}
        />
      </QueryClientProvider>,
    );
    expect(notFoundHtml).toContain("Job Not Visible");
    expect(notFoundHtml).not.toContain('data-testid="job-detail-view"');
    expect(notFoundHtml).not.toContain("bind-secret-99");

    runtime.dispose();
  });

  it("A2-V09 / A2-V10: performs targeted cache invalidation, preserves unrelated scopes, fences stale sessions, and distinguishes 403/404 from empty", async () => {
    const runtime = await createAuthedRuntime("alpha_trainer", "tenant-alpha");
    const epoch1Session = runtime.sessionManager.getSnapshot();
    const principal1 = epoch1Session.principal!;
    const client1 = runtime.queryCache.getSnapshot().client;

    const jobsKey = buildScopedProtectedQueryKey(epoch1Session, {
      ...PROTECTED_RESOURCE_SCOPES.trainingJobs,
      qualifiers: [25, 0],
    });
    const datasetsKey = buildScopedProtectedQueryKey(epoch1Session, {
      ...PROTECTED_RESOURCE_SCOPES.datasets,
      qualifiers: [25, 0],
    });

    expect(
      buildProtectedResourcePrefix(
        epoch1Session.epoch,
        principal1,
        "management",
        "training-jobs",
      ),
    ).toEqual([
      "protected",
      CONTRACT_BUILD_METADATA.deployment_profile,
      epoch1Session.epoch,
      principal1.tenant_id,
      principal1.user_id,
      "management",
      "training-jobs",
    ]);

    client1.setQueryData(jobsKey, { items: ["job-1"] });
    client1.setQueryData(datasetsKey, { items: ["ds-1"] });

    const invalidateSpy = vi.spyOn(client1, "invalidateQueries");
    const invalidated = await invalidateProtectedScopes({
      queryCache: runtime.queryCache,
      initiatingEpoch: epoch1Session.epoch,
      principal: principal1,
      targets: [PROTECTED_RESOURCE_SCOPES.trainingJobs],
    });
    expect(invalidated).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: buildProtectedResourcePrefix(
        epoch1Session.epoch,
        principal1,
        "management",
        "training-jobs",
      ),
      exact: false,
    });
    // Unrelated datasets cache was NOT cleared
    expect(client1.getQueryData(datasetsKey)).toEqual({ items: ["ds-1"] });

    // Auth-loss cache purge clears only the targeted key
    expect(
      purgeProtectedQueryOnAuthLoss({
        queryCache: runtime.queryCache,
        initiatingEpoch: epoch1Session.epoch,
        queryKey: datasetsKey,
      }),
    ).toBe(true);
    expect(client1.getQueryData(datasetsKey)).toBeUndefined();

    // A2-V10: Session rotates (logout + new login) -> late invalidation from epoch1 MUST be fenced
    await runtime.sessionManager.logout();
    await runtime.sessionManager.login(
      { tenant_id: "tenant-alpha", username: "alpha_trainer", password: "synthetic-password-123" },
      { requireDiscoveredIdentity: true },
    );
    const client2 = runtime.queryCache.getSnapshot().client;
    const spy2 = vi.spyOn(client2, "invalidateQueries");

    const staleInvalidated = await invalidateProtectedScopes({
      queryCache: runtime.queryCache,
      initiatingEpoch: epoch1Session.epoch,
      principal: principal1,
      targets: [PROTECTED_RESOURCE_SCOPES.trainingJobs],
    });
    expect(staleInvalidated).toBe(false);
    expect(spy2).not.toHaveBeenCalled();

    // View-state classifier never turns 403/404 into empty and flags shouldPurgeCache
    const forbiddenView = resolveProtectedQueryViewState({
      isAuthenticated: true,
      isPending: false,
      isError: true,
      data: { items: ["stale-secret"] },
      failure: makeFailure(403),
      isEmpty: (d) => d.items.length === 0,
    });
    expect(forbiddenView).toMatchObject({ kind: "forbidden", data: null, shouldPurgeCache: true });

    const notFoundView = resolveProtectedQueryViewState({
      isAuthenticated: true,
      isPending: false,
      isError: true,
      data: { items: ["stale-secret"] },
      failure: makeFailure(404),
      isEmpty: (d) => d.items.length === 0,
    });
    expect(notFoundView).toMatchObject({ kind: "not_found", data: null, shouldPurgeCache: true });

    const emptyView = resolveProtectedQueryViewState({
      isAuthenticated: true,
      isPending: false,
      isError: false,
      data: { items: [] as string[] },
      failure: null,
      isEmpty: (d) => d.items.length === 0,
    });
    expect(emptyView.kind).toBe("empty");

    runtime.dispose();
  });

  it("Finding 04: synchronously isolates observation state across Resource A->B->C, session switches, auth-loss resume recovery, and unmount fencing", async () => {
    const runtime = await createAuthedRuntime("alpha_trainer", "tenant-alpha");
    const session1 = runtime.sessionManager.getSnapshot();
    const client1 = runtime.queryCache.getSnapshot().client;

    const makeDetail = (
      jobId: string,
      state: string,
      revision: number,
      attemptId = "att-1",
    ): BoundedStatusReadResult<TrainingJobObservable> => ({
      requestId: `req-${jobId}-r${revision}`,
      data: {
        job_id: jobId,
        state,
        phase: state.toLowerCase(),
        revision,
        attempt_id: attemptId,
        status_url: `/mgmt/api/v1/training/jobs/${jobId}`,
      },
    });

    const flushMicrotasks = async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    };

    // 1. Resource A observes RUNNING, then switches to Resource B -> synchronous wipe before B resolves
    let resolveB!: (res: BoundedStatusReadResult<TrainingJobObservable>) => void;
    const readStatus = vi.fn<
      (params: {
        readonly resourceId: string;
        readonly advertisedStatusUrl?: string | undefined;
        readonly signal: AbortSignal;
        readonly timeoutMs: number;
      }) => Promise<BoundedStatusReadResult<TrainingJobObservable>>
    >();

    readStatus.mockResolvedValueOnce(makeDetail("job-A", "RUNNING", 1));

    const controller = new BoundedJobObservationController<TrainingJobObservable>(client1, {
      session: session1,
      service: "management",
      resourceKey: "training-job-detail",
      resourceId: "job-A",
      policy: TRAINING_JOB_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 60_000,
    });
    controller.mount();
    await flushMicrotasks();

    expect(controller.getSnapshot().detail?.job_id).toBe("job-A");
    expect(controller.getSnapshot().timeline).toHaveLength(1);
    expect(controller.getSnapshot().lastObservedIso).not.toBeNull();

    // Switch A -> B: synchronously clears A's timeline, lastObservedIso, and detail BEFORE B resolves!
    readStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveB = resolve;
        }),
    );
    controller.syncOptions(client1, {
      session: session1,
      service: "management",
      resourceKey: "training-job-detail",
      resourceId: "job-B",
      policy: TRAINING_JOB_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 60_000,
    });
    expect(controller.getSnapshot().detail).toBeNull();
    expect(controller.getSnapshot().timeline).toEqual([]);
    expect(controller.getSnapshot().lastObservedIso).toBeNull();

    // Rapid switch B -> C BEFORE B resolves: late B response MUST NOT appear under C!
    readStatus.mockResolvedValueOnce(makeDetail("job-C", "QUEUED", 1));
    controller.syncOptions(client1, {
      session: session1,
      service: "management",
      resourceKey: "training-job-detail",
      resourceId: "job-C",
      policy: TRAINING_JOB_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 60_000,
    });
    resolveB(makeDetail("job-B", "RUNNING", 2));
    await flushMicrotasks();

    expect(controller.getSnapshot().detail?.job_id).toBe("job-C");
    expect(controller.getSnapshot().timeline.every((e) => e.resourceId === "job-C")).toBe(true);
    // Advertised status URL from job-A was NOT leaked to job-B or job-C!
    expect(readStatus.mock.calls[1]![0].advertisedStatusUrl).toBeUndefined();
    expect(readStatus.mock.calls[2]![0].advertisedStatusUrl).toBeUndefined();

    // 2. Authorization loss (403) after successful read on job-C -> purges cache & suppresses detail/timeline
    const err403 = new TransportError({
      kind: "http_error",
      status: 403,
      errorCode: "FORBIDDEN",
      message: "Revoked",
      requestId: "req-403-c",
      contentType: "application/json",
    });
    readStatus.mockRejectedValueOnce(err403);
    controller.resume();
    await flushMicrotasks();

    expect(controller.getSnapshot().suppressProtectedState).toBe(true);
    expect(controller.getSnapshot().detail).toBeNull();
    expect(controller.getSnapshot().timeline).toEqual([]);
    expect(controller.getSnapshot().failure?.status).toBe(403);
    expect(controller.getSnapshot().stopReason).toBe("auth_or_access_denied");

    // 3. Resume after auth loss: stays suppressed WHILE refetch is in flight, and stays suppressed on failed resume
    let rejectResume1!: (err: unknown) => void;
    readStatus.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectResume1 = rej;
        }),
    );
    controller.resume();
    expect(controller.getSnapshot().suppressProtectedState).toBe(true);
    expect(controller.getSnapshot().detail).toBeNull();
    expect(controller.getSnapshot().failure?.status).toBe(403);

    rejectResume1(err403);
    await flushMicrotasks();
    expect(controller.getSnapshot().suppressProtectedState).toBe(true);
    expect(controller.getSnapshot().detail).toBeNull();

    // 4. Successful authorized resume: clears auth failure and displays fresh detail!
    readStatus.mockResolvedValueOnce(makeDetail("job-C", "SUCCEEDED", 5));
    controller.resume();
    await flushMicrotasks();
    expect(controller.getSnapshot().suppressProtectedState).toBe(false);
    expect(controller.getSnapshot().failure).toBeNull();
    expect(controller.getSnapshot().detail?.state).toBe("SUCCEEDED");
    expect(controller.getSnapshot().stopReason).toBe("terminal_state");

    // 5. Same resourceId under a DIFFERENT session epoch resets timeline & isolates cache
    await runtime.sessionManager.logout();
    await runtime.sessionManager.login(
      { tenant_id: "tenant-alpha", username: "alpha_trainer", password: "synthetic-password-123" },
      { requireDiscoveredIdentity: true },
    );
    const session2 = runtime.sessionManager.getSnapshot();
    const client2 = runtime.queryCache.getSnapshot().client;
    readStatus.mockResolvedValueOnce(makeDetail("job-C", "SUCCEEDED", 5));
    controller.syncOptions(client2, {
      session: session2,
      service: "management",
      resourceKey: "training-job-detail",
      resourceId: "job-C",
      policy: TRAINING_JOB_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 60_000,
    });
    expect(controller.getSnapshot().timeline).toEqual([]);
    await flushMicrotasks();
    expect(controller.getSnapshot().detail?.job_id).toBe("job-C");

    // 6. Missing resourceId or invalid session: resume() issues ZERO reads
    const callsBeforeInvalidResume = readStatus.mock.calls.length;
    controller.syncOptions(client2, {
      session: session2,
      service: "management",
      resourceKey: "training-job-detail",
      resourceId: null,
      policy: TRAINING_JOB_OBSERVATION_POLICY,
      readStatus,
    });
    controller.resume();
    await flushMicrotasks();
    expect(readStatus.mock.calls.length).toBe(callsBeforeInvalidResume);

    // 7. Unmount fences late response
    let resolveLate!: (res: BoundedStatusReadResult<TrainingJobObservable>) => void;
    readStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    controller.syncOptions(client2, {
      session: session2,
      service: "management",
      resourceKey: "training-job-detail",
      resourceId: "job-D",
      policy: TRAINING_JOB_OBSERVATION_POLICY,
      readStatus,
    });
    controller.unmount();
    resolveLate(makeDetail("job-D", "RUNNING", 1));
    await flushMicrotasks();
    expect(controller.getSnapshot().detail).toBeNull();

    runtime.dispose();
  });

  it("AH-PR03: supports loadInitial with autoStart=false, awaitable one-shot refresh without restarting polling or resetting budget, in-flight superseding, auth-loss recovery, and budget expiry during in-flight poll", async () => {
    const runtime = await createAuthedRuntime("alpha_ingest", "tenant-alpha");
    const session = runtime.sessionManager.getSnapshot();
    const client = runtime.queryCache.getSnapshot().client;

    interface TestIngestionDetail {
      readonly job_id: string;
      readonly state: string;
      readonly revision: number;
      readonly attempt_id: string | null;
      readonly status_url?: string;
    }

    const makeIng = (
      jobId: string,
      state: string,
      revision: number,
    ): BoundedStatusReadResult<TestIngestionDetail> => ({
      requestId: `req-${jobId}-r${revision}`,
      data: {
        job_id: jobId,
        state,
        revision,
        attempt_id: null,
        status_url: `/mgmt/api/v1/ingestion/jobs/${jobId}`,
      },
    });

    const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const readStatus = vi.fn<
      (params: {
        readonly resourceId: string;
        readonly advertisedStatusUrl?: string | undefined;
        readonly signal: AbortSignal;
        readonly timeoutMs: number;
      }) => Promise<BoundedStatusReadResult<TestIngestionDetail>>
    >();

    // 1. loadInitial=true with autoStart=false performs ONE initial GET without starting polling
    readStatus.mockResolvedValueOnce(makeIng("ing-1", "QUEUED", 1));
    const controller = new BoundedJobObservationController<TestIngestionDetail>(client, {
      session,
      service: "management",
      resourceKey: "ingestion-job-detail",
      resourceId: "ing-1",
      policy: INGESTION_JOB_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 25,
      observationBudgetMs: 120,
      autoStart: false,
      loadInitial: true,
    });
    controller.mount();
    await waitMs(65);
    expect(readStatus).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().detail?.state).toBe("QUEUED");
    expect(controller.getSnapshot().observing).toBe(false);
    expect(controller.getSnapshot().stopReason).toBeNull();

    // 2. Manual refresh while stopped returns fresh ok WITHOUT restarting polling
    readStatus.mockResolvedValueOnce(makeIng("ing-1", "ACQUIRING", 2));
    const r1 = await controller.refresh();
    expect(r1).toEqual({
      status: "ok",
      detail: expect.objectContaining({ job_id: "ing-1", state: "ACQUIRING", revision: 2 }),
      requestId: "req-ing-1-r2",
    });
    expect(controller.getSnapshot().observing).toBe(false);
    expect(readStatus.mock.calls[1]![0].advertisedStatusUrl).toBe("/mgmt/api/v1/ingestion/jobs/ing-1");
    await waitMs(50);
    expect(readStatus).toHaveBeenCalledTimes(2);

    // 3. Failed refresh with previously cached data NEVER reports stale cached data as fresh ok
    readStatus.mockRejectedValueOnce(
      new TransportError({
        kind: "http_error",
        status: 503,
        errorCode: "DEPENDENCY_UNAVAILABLE",
        message: "Temporary outage",
        requestId: "req-503",
        contentType: "application/json",
        retryable: false,
      }),
    );
    const rErr = await controller.refresh();
    expect(rErr.status).toBe("error");
    if (rErr.status === "error") {
      expect(rErr.failure.status).toBe(503);
    }
    expect(controller.getSnapshot().failure?.status).toBe(503);
    expect(controller.getSnapshot().observing).toBe(false);

    // 4. Refresh 403 -> suppresses protected state & purges cache; subsequent 503 keeps suppression;
    //    subsequent 200 clears suppression and returns ok
    readStatus.mockRejectedValueOnce(
      new TransportError({
        kind: "http_error",
        status: 403,
        errorCode: "FORBIDDEN",
        message: "Access revoked",
        requestId: "req-403",
        contentType: "application/json",
      }),
    );
    const r403 = await controller.refresh();
    expect(r403.status).toBe("error");
    if (r403.status === "error") {
      expect(r403.failure.status).toBe(403);
    }
    expect(controller.getSnapshot().suppressProtectedState).toBe(true);
    expect(controller.getSnapshot().detail).toBeNull();
    expect(controller.getSnapshot().isPending).toBe(false);

    readStatus.mockRejectedValueOnce(
      new TransportError({
        kind: "http_error",
        status: 503,
        errorCode: "DEPENDENCY_UNAVAILABLE",
        message: "Still down",
        requestId: "req-503-after-403",
        contentType: "application/json",
        retryable: false,
      }),
    );
    const r503After403 = await controller.refresh();
    expect(r503After403.status).toBe("error");
    expect(controller.getSnapshot().suppressProtectedState).toBe(true);
    expect(controller.getSnapshot().detail).toBeNull();

    readStatus.mockResolvedValueOnce(makeIng("ing-1", "ACQUIRING", 3));
    const rRecovered = await controller.refresh();
    expect(rRecovered.status).toBe("ok");
    expect(controller.getSnapshot().suppressProtectedState).toBe(false);
    expect(controller.getSnapshot().failure).toBeNull();
    expect(controller.getSnapshot().detail?.revision).toBe(3);

    // 5. Concurrent polling + manual refresh supersedes pre-existing in-flight poll and does NOT reset budget
    let firstPollSignal: AbortSignal | null = null;
    let resolvePreAdmissionPoll!: (res: BoundedStatusReadResult<TestIngestionDetail>) => void;
    readStatus.mockImplementationOnce(
      ({ signal }) =>
        new Promise((resolve) => {
          firstPollSignal = signal;
          resolvePreAdmissionPoll = resolve;
        }),
    );
    controller.resume();
    await waitMs(10);
    expect(firstPollSignal).not.toBeNull();
    expect(firstPollSignal!.aborted).toBe(false);

    readStatus.mockResolvedValueOnce(makeIng("ing-1", "VALIDATING", 4));
    const freshAfterSupersede = await controller.refresh();
    expect(firstPollSignal!.aborted).toBe(true);
    // Late settlement of superseded poll cannot overwrite fresh result
    resolvePreAdmissionPoll(makeIng("ing-1", "QUEUED", 1));
    expect(freshAfterSupersede.status).toBe("ok");
    if (freshAfterSupersede.status === "ok") {
      expect(freshAfterSupersede.detail.state).toBe("VALIDATING");
    }
    expect(controller.getSnapshot().detail?.state).toBe("VALIDATING");

    // 6. Observation budget expires during an in-flight poll without resetting budget on refresh
    let budgetPollSignal: AbortSignal | null = null;
    readStatus.mockImplementation(
      ({ signal }) =>
        new Promise(() => {
          budgetPollSignal = signal;
        }),
    );
    await waitMs(150);
    expect(controller.getSnapshot().observing).toBe(false);
    expect(controller.getSnapshot().stopReason).toBe("observation_budget_elapsed");
    if (budgetPollSignal) {
      expect((budgetPollSignal as AbortSignal).aborted).toBe(true);
    }

    // 7. Unknown state stops fail-closed
    readStatus.mockReset();
    readStatus.mockResolvedValueOnce(makeIng("ing-1", "FUTURE_UNKNOWN_STATE", 9));
    controller.resume();
    await waitMs(25);
    expect(controller.getSnapshot().observing).toBe(false);
    expect(controller.getSnapshot().stopReason).toBe("unknown_state");

    // 8. Context switch during in-flight refresh returns context_lost
    let resolveSwitched!: (res: BoundedStatusReadResult<TestIngestionDetail>) => void;
    readStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSwitched = resolve;
        }),
    );
    const pendingRefresh = controller.refresh();
    await waitMs(10);
    readStatus.mockResolvedValueOnce(makeIng("ing-2", "QUEUED", 1));
    controller.syncOptions(client, {
      session,
      service: "management",
      resourceKey: "ingestion-job-detail",
      resourceId: "ing-2",
      policy: INGESTION_JOB_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 25,
      observationBudgetMs: 120,
      autoStart: false,
      loadInitial: true,
    });
    resolveSwitched(makeIng("ing-1", "PUBLISHED", 99));
    expect(await pendingRefresh).toEqual({ status: "context_lost" });
    await waitMs(25);
    expect(controller.getSnapshot().detail?.job_id).toBe("ing-2");

    controller.unmount();
    runtime.dispose();
  });

  it("AH03-R01: supersedes in-flight cold-cache initial read, concurrent cold-cache refreshes, and post-403 cache-eviction recovery reads", async () => {
    const runtime = await createAuthedRuntime("alpha_cold", "tenant-alpha");
    const session = runtime.sessionManager.getSnapshot();
    const client = runtime.queryCache.getSnapshot().client;

    interface TestIngestionDetail {
      readonly job_id: string;
      readonly state: string;
      readonly revision: number;
      readonly attempt_id: string | null;
      readonly status_url?: string;
    }

    const makeIng = (
      jobId: string,
      state: string,
      revision: number,
    ): BoundedStatusReadResult<TestIngestionDetail> => ({
      requestId: `req-${jobId}-r${revision}`,
      data: {
        job_id: jobId,
        state,
        revision,
        attempt_id: null,
        status_url: `/mgmt/api/v1/ingestion/jobs/${jobId}`,
      },
    });

    const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const readStatus = vi.fn<
      (params: {
        readonly resourceId: string;
        readonly advertisedStatusUrl?: string | undefined;
        readonly signal: AbortSignal;
        readonly timeoutMs: number;
      }) => Promise<BoundedStatusReadResult<TestIngestionDetail>>
    >();

    // 1. Cold-cache initial GET in flight (state.data === undefined) -> refresh() MUST cancel it
    //    and issue a genuinely new status read whose result cannot be overwritten by the stale read.
    let initialSignal: AbortSignal | null = null;
    let resolveInitial!: (res: BoundedStatusReadResult<TestIngestionDetail>) => void;
    readStatus.mockImplementationOnce(
      ({ signal }) =>
        new Promise((resolve) => {
          initialSignal = signal;
          resolveInitial = resolve;
        }),
    );

    const controller = new BoundedJobObservationController<TestIngestionDetail>(client, {
      session,
      service: "management",
      resourceKey: "ingestion-job-detail",
      resourceId: "ing-cold-1",
      policy: INGESTION_JOB_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 60_000,
      observationBudgetMs: 120_000,
      autoStart: false,
      loadInitial: true,
    });
    controller.mount();
    await waitMs(10);
    expect(readStatus).toHaveBeenCalledTimes(1);
    expect(initialSignal).not.toBeNull();
    expect(initialSignal!.aborted).toBe(false);
    expect(controller.getSnapshot().detail).toBeNull();

    readStatus.mockResolvedValueOnce(makeIng("ing-cold-1", "CANCELLED", 2));
    const coldRefresh = await controller.refresh();
    expect(initialSignal!.aborted).toBe(true);
    expect(readStatus).toHaveBeenCalledTimes(2);
    expect(coldRefresh).toEqual({
      status: "ok",
      detail: expect.objectContaining({ job_id: "ing-cold-1", state: "CANCELLED", revision: 2 }),
      requestId: "req-ing-cold-1-r2",
    });

    // Late settlement of the aborted pre-refresh initial GET MUST NOT overwrite fresh state
    resolveInitial(makeIng("ing-cold-1", "QUEUED", 1));
    await waitMs(15);
    expect(controller.getSnapshot().detail?.state).toBe("CANCELLED");
    expect(controller.getSnapshot().detail?.revision).toBe(2);

    // 2. Post-403 cache eviction (query removed -> cold cache again) + concurrent refresh() calls:
    //    first recovery refresh is superseded by second recovery refresh while keeping suppression latched.
    readStatus.mockRejectedValueOnce(
      new TransportError({
        kind: "http_error",
        status: 403,
        errorCode: "FORBIDDEN",
        message: "Access revoked",
        requestId: "req-cold-403",
        contentType: "application/json",
      }),
    );
    const denied = await controller.refresh();
    expect(denied.status).toBe("error");
    expect(controller.getSnapshot().suppressProtectedState).toBe(true);
    expect(controller.getSnapshot().detail).toBeNull();

    let firstRecoverySignal: AbortSignal | null = null;
    let resolveFirstRecovery!: (res: BoundedStatusReadResult<TestIngestionDetail>) => void;
    readStatus.mockImplementationOnce(
      ({ signal }) =>
        new Promise((resolve) => {
          firstRecoverySignal = signal;
          resolveFirstRecovery = resolve;
        }),
    );
    const p1 = controller.refresh();
    await waitMs(10);
    expect(firstRecoverySignal).not.toBeNull();
    expect(firstRecoverySignal!.aborted).toBe(false);
    expect(controller.getSnapshot().suppressProtectedState).toBe(true);

    readStatus.mockResolvedValueOnce(makeIng("ing-cold-1", "PUBLISHED", 5));
    const p2 = controller.refresh();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(firstRecoverySignal!.aborted).toBe(true);
    expect(r1).toEqual({ status: "cancelled" });
    expect(r2).toEqual({
      status: "ok",
      detail: expect.objectContaining({ job_id: "ing-cold-1", state: "PUBLISHED", revision: 5 }),
      requestId: "req-ing-cold-1-r5",
    });
    // Late settlement of superseded recovery read cannot overwrite the fresh PUBLISHED result
    resolveFirstRecovery(makeIng("ing-cold-1", "QUEUED", 1));
    await waitMs(15);
    expect(controller.getSnapshot().suppressProtectedState).toBe(false);
    expect(controller.getSnapshot().detail?.state).toBe("PUBLISHED");
    expect(controller.getSnapshot().resultAvailable).toBe(true);

    controller.unmount();
    runtime.dispose();
  });

  it("AH03-R02: pauses scheduled polling when backgrounded via TanStack focusManager, resumes on focus within budget, and stops on budget expiry while hidden", async () => {
    const runtime = await createAuthedRuntime("alpha_focus", "tenant-alpha");
    const session = runtime.sessionManager.getSnapshot();
    const client = runtime.queryCache.getSnapshot().client;

    const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let revision = 0;
    const readStatus = vi.fn(async () => {
      revision += 1;
      return {
        requestId: `req-focus-${revision}`,
        data: {
          job_id: "build-focus-1",
          state: "RUNNING",
          attempt_count: revision,
          status_url: "/mgmt/api/v1/datasets/build-jobs/build-focus-1",
        },
      };
    });

    const controller = new BoundedJobObservationController(client, {
      session,
      service: "management",
      resourceKey: "dataset-build-job-detail",
      resourceId: "build-focus-1",
      policy: DATASET_BUILD_OBSERVATION_POLICY,
      readStatus,
      pollIntervalMs: 25,
      observationBudgetMs: 180,
      autoStart: true,
    });

    try {
      focusManager.setFocused(true);
      controller.mount();
      await waitMs(15);
      expect(readStatus).toHaveBeenCalledTimes(1);

      // Background tab: scheduled poll defers instead of firing while hidden
      focusManager.setFocused(false);
      await waitMs(65);
      expect(readStatus).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().observing).toBe(true);

      // Foreground tab before budget expires: deferred poll dispatches immediately
      focusManager.setFocused(true);
      await waitMs(15);
      expect(readStatus).toHaveBeenCalledTimes(2);

      // Background again and let observation budget expire while hidden -> no poll on foreground return
      focusManager.setFocused(false);
      await waitMs(160);
      expect(controller.getSnapshot().observing).toBe(false);
      expect(controller.getSnapshot().stopReason).toBe("observation_budget_elapsed");
      const callsAtExpiry = readStatus.mock.calls.length;

      focusManager.setFocused(true);
      await waitMs(40);
      expect(readStatus).toHaveBeenCalledTimes(callsAtExpiry);
    } finally {
      focusManager.setFocused(undefined);
      controller.unmount();
      runtime.dispose();
    }
  });
});
