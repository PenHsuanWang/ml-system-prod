/**
 * Actual React 19 StrictMode hook and component lifecycle regression tests covering:
 * - F02-R1: `useSafeMutation` under React StrictMode, unmount/remount, context/operation/session switches
 * - F04-R1: `useBoundedJobObservation` under React StrictMode, resource/session/QueryClient switches,
 *           unmount during active read, and 403 -> explicit `resume()` suppression invariant
 * - F05-R1: `ConfigSchemaEditor` controlled draft synchronization under same/compatible schema,
 *           incomplete numeric preservation, and Structured <-> Raw JSON transitions
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TransportError } from "../src/api/transport/httpClient";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import type { SessionSnapshot } from "../src/shared/auth/sessionManager";
import {
  useSafeMutation,
  type SafeMutationHandle,
} from "../src/shared/mutation/useSafeMutation";
import type { MutationExecutionContext, MutationOperation } from "../src/shared/mutation/mutationSafety";
import {
  TRAINING_JOB_OBSERVATION_POLICY,
  type TrainingJobObservable,
} from "../src/shared/observation/jobObservation";
import {
  useBoundedJobObservation,
  type BoundedJobObservationState,
} from "../src/shared/observation/useBoundedJobObservation";
import {
  createConfigDraftFromExample,
  evaluateConfigDraft,
  prepareConfigurationSchema,
  type ConfigurationDraft,
} from "../src/shared/schema/configurationSchema";
import { ConfigSchemaEditor } from "../src/shared/ui/ConfigSchemaEditor";
import { installReactStrictModeDom, type InstalledTestDom } from "./helpers/reactStrictModeDom";

type TestTrainingJob = TrainingJobObservable;

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-hook-test" },
  });
}

async function createAuthedRuntimeForHooks(username = "alpha_trainer") {
  let activeUser = username;
  const runtime = createFrontendRuntime({
    origin: "http://127.0.0.1:8080",
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/identity/login")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { username?: string };
        activeUser = body.username ?? activeUser;
        return jsonRes({ access_token: `tok-${activeUser}`, token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/identity/me")) {
        return jsonRes({
          user_id: `u-${activeUser}`,
          tenant_id: "tenant-alpha",
          username: activeUser,
          permissions: ["ml:train", "ml:dataset:manage"],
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
      capabilities_url: "/mgmt/api/v1/capabilities",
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
    { tenant_id: "tenant-alpha", username: activeUser, password: "pw" },
    { requireDiscoveredIdentity: true },
  );
  return runtime;
}

function makeSession(epoch: number, userId = "u-1", tenantId = "tenant-alpha"): SessionSnapshot {
  return {
    status: "authenticated",
    epoch,
    principal: {
      user_id: userId,
      tenant_id: tenantId,
      username: `user_${userId}`,
      permissions: ["ml:train", "ml:dataset:manage"],
    },
    expiresAtMs: Date.now() + 600_000,
    identityLinks: null,
    identityDiscoveryError: null,
    lastInvalidationReason: null,
    lastLogoutOutcome: null,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const BUILDER_2_SCHEMA = {
  $defs: {
    BuilderConfiguration: {
      additionalProperties: false,
      properties: {
        recipe_id: { minLength: 1, maxLength: 128, type: "string" },
        segment_id: { minimum: 1, maximum: 1000, type: "integer" },
        split_seed: { default: 43, minimum: 0, maximum: 1000, type: "integer" },
      },
      required: ["recipe_id", "segment_id"],
      type: "object",
    },
  },
  additionalProperties: false,
  properties: {
    builder_id: { const: "ebm-dataset-builder", type: "string" },
    builder_version: { const: "2.0.0", type: "string" },
    dataset_id: { minLength: 1, maxLength: 64, type: "string" },
    configuration: { $ref: "#/$defs/BuilderConfiguration" },
  },
  required: ["builder_id", "builder_version", "dataset_id", "configuration"],
  type: "object",
};

const BUILDER_EXAMPLE_A = {
  builder_id: "ebm-dataset-builder",
  builder_version: "2.0.0",
  dataset_id: "dataset-a",
  configuration: { recipe_id: "recipe-a", segment_id: 1, split_seed: 43 },
};

const BUILDER_EXAMPLE_B = {
  builder_id: "ebm-dataset-builder",
  builder_version: "2.0.0",
  dataset_id: "dataset-b",
  configuration: { recipe_id: "recipe-b", segment_id: 7, split_seed: 99 },
};

describe("Actual React 19 StrictMode hook and component lifecycle tests (F02-R1, F04-R1, F05-R1)", () => {
  let createRoot!: typeof import("react-dom/client").createRoot;
  let dom: InstalledTestDom | null = null;
  let root: Root | null = null;

  beforeAll(async () => {
    // Install DOM before loading react-dom/client so React evaluates `canUseDOM` and
    // `isInputEventSupported` cleanly for native controlled `<input>`/`<textarea>` onChange.
    dom = installReactStrictModeDom();
    ({ createRoot } = await import("react-dom/client"));
  });

  beforeEach(() => {
    if (dom) {
      dom.container.textContent = "";
    }
  });

  afterEach(async () => {
    if (root) {
      const currentRoot = root;
      root = null;
      await act(async () => {
        currentRoot.unmount();
      });
    }
  });

  afterAll(() => {
    if (dom) {
      dom.teardown();
      dom = null;
    }
  });

  it("F02-R1: useSafeMutation survives React StrictMode effect replay, fences unmount/remount, and resets cleanly on context, operation, and session changes", async () => {
    const runtime = await createAuthedRuntimeForHooks("user_1");
    const queryCache = runtime.queryCache;

    const strictModeLifecycle: string[] = [];
    const executeSpy = vi.fn<
      (
        payload: { id: string },
        ctx: MutationExecutionContext,
      ) => Promise<{ status: number; data: { job_id: string; status_url: string }; requestId: string | null }>
    >();

    let latestHandle!: SafeMutationHandle<{ id: string }, { job_id: string; status_url: string }>;

    function MutationProbe(props: {
      session: SessionSnapshot;
      operation: MutationOperation;
      contextKey: string;
    }) {
      useEffect(() => {
        strictModeLifecycle.push("mount");
        return () => {
          strictModeLifecycle.push("cleanup");
        };
      }, []);

      const handle = useSafeMutation<{ id: string }, { job_id: string; status_url: string }>({
        session: props.session,
        queryCache,
        service: "management",
        operation: props.operation,
        contextKey: props.contextKey,
        executeRequest: executeSpy,
        extractAsyncHandle: (d) => ({ jobId: d.job_id, statusUrl: d.status_url }),
      });
      latestHandle = handle;

      return (
        <div data-testid="mutation-state">
          {handle.outcome.kind}|{String(handle.busy)}|{String(handle.requiresRecovery)}
        </div>
      );
    }

    // 1. Mount inside real React.StrictMode (confirming double setup/cleanup/setup actually ran!)
    const epoch1Session = runtime.sessionManager.getSnapshot();
    await act(async () => {
      root = createRoot(dom!.container as unknown as Element);
      root.render(
        <StrictMode>
          <MutationProbe
            session={epoch1Session}
            operation="training.submit"
            contextKey="resource-A"
          />
        </StrictMode>,
      );
    });
    expect(strictModeLifecycle).toEqual(["mount", "cleanup", "mount"]);

    // 2. Subsequent submission MUST work after StrictMode replay (regression for permanent dispose bug)
    const firstDeferred = createDeferred<{
      status: number;
      data: { job_id: string; status_url: string };
      requestId: string | null;
    }>();
    executeSpy.mockImplementationOnce(() => firstDeferred.promise);

    let p1!: Promise<unknown>;
    let pDuplicate!: Promise<unknown>;
    await act(async () => {
      p1 = latestHandle.submit({ id: "payload-1" });
      // Synchronous double-submit while p1 is in flight MUST be blocked
      pDuplicate = latestHandle.submit({ id: "payload-1" });
    });
    expect(await pDuplicate).toBeNull();
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(latestHandle.busy).toBe(true);

    await act(async () => {
      firstDeferred.resolve({
        status: 202,
        data: { job_id: "job-strict-1", status_url: "/mgmt/api/v1/training/jobs/job-strict-1" },
        requestId: "req-strict-1",
      });
      await p1;
    });
    expect(latestHandle.outcome).toMatchObject({
      kind: "accepted_async",
      status: 202,
      jobId: "job-strict-1",
    });
    expect(latestHandle.busy).toBe(false);

    // 3. Resource contextKey change immediately clears previous outcome & operation change resets state
    await act(async () => {
      root!.render(
        <StrictMode>
          <MutationProbe
            session={epoch1Session}
            operation="training.submit"
            contextKey="resource-B"
          />
        </StrictMode>,
      );
    });
    expect(latestHandle.outcome.kind).toBe("idle");

    // Trigger ambiguous failure under resource-B, then verify operation change clears it cleanly
    executeSpy.mockRejectedValueOnce(
      new TransportError({
        kind: "timeout",
        status: null,
        errorCode: "REQUEST_TIMEOUT",
        message: "Timed out",
        requestId: "req-ambig-strict",
        contentType: null,
      }),
    );
    await act(async () => {
      await latestHandle.submit({ id: "payload-b" });
    });
    expect(latestHandle.requiresRecovery).toBe(true);
    expect(latestHandle.outcome.kind).toBe("ambiguous");

    // Operation switch clears prior ambiguous state for the old operation
    await act(async () => {
      root!.render(
        <StrictMode>
          <MutationProbe
            session={epoch1Session}
            operation="model.approve"
            contextKey="resource-B"
          />
        </StrictMode>,
      );
    });
    expect(latestHandle.outcome.kind).toBe("idle");
    expect(latestHandle.requiresRecovery).toBe(false);

    // 4. Session epoch change aborts in-flight work and clears state
    let observedAbortSignal: AbortSignal | null = null;
    const sessionSwitchDeferred = createDeferred<{
      status: number;
      data: { job_id: string; status_url: string };
      requestId: string | null;
    }>();
    executeSpy.mockImplementationOnce((_payload, ctx) => {
      observedAbortSignal = ctx.signal;
      return sessionSwitchDeferred.promise;
    });

    let pSessionSwitch!: Promise<unknown>;
    await act(async () => {
      pSessionSwitch = latestHandle.submit({ id: "before-session-switch" });
    });
    expect(observedAbortSignal!.aborted).toBe(false);

    await runtime.sessionManager.login(
      { tenant_id: "tenant-alpha", username: "user_2", password: "pw" },
      { requireDiscoveredIdentity: true },
    );
    const epoch2Session = runtime.sessionManager.getSnapshot();
    await act(async () => {
      root!.render(
        <StrictMode>
          <MutationProbe
            session={epoch2Session}
            operation="model.approve"
            contextKey="resource-B"
          />
        </StrictMode>,
      );
    });
    expect(observedAbortSignal!.aborted).toBe(true);

    // Late resolution from epoch 1 is fenced and returns null without touching epoch 2 state
    await act(async () => {
      sessionSwitchDeferred.resolve({
        status: 200,
        data: { job_id: "stale", status_url: "/stale" },
        requestId: "req-stale",
      });
      expect(await pSessionSwitch).toBeNull();
    });
    expect(latestHandle.outcome.kind).toBe("idle");

    // 5. Actual unmount during active submission aborts signal and fences late response; remount works!
    let unmountSignal: AbortSignal | null = null;
    const unmountDeferred = createDeferred<{
      status: number;
      data: { job_id: string; status_url: string };
      requestId: string | null;
    }>();
    executeSpy.mockImplementationOnce((_payload, ctx) => {
      unmountSignal = ctx.signal;
      return unmountDeferred.promise;
    });

    let pUnmount!: Promise<unknown>;
    await act(async () => {
      pUnmount = latestHandle.submit({ id: "before-unmount" });
    });
    expect(unmountSignal!.aborted).toBe(false);

    await act(async () => {
      root!.render(<StrictMode>{null}</StrictMode>);
    });
    expect(unmountSignal!.aborted).toBe(true);

    await act(async () => {
      unmountDeferred.resolve({
        status: 200,
        data: { job_id: "late-after-unmount", status_url: "/late" },
        requestId: "req-late",
      });
      expect(await pUnmount).toBeNull();
    });

    // Remount fresh component under StrictMode -> submits normally!
    executeSpy.mockResolvedValueOnce({
      status: 201,
      data: { job_id: "after-remount", status_url: "/remount" },
      requestId: "req-remount",
    });
    await act(async () => {
      root!.render(
        <StrictMode>
          <MutationProbe
            session={epoch2Session}
            operation="model.approve"
            contextKey="resource-C"
          />
        </StrictMode>,
      );
    });
    await act(async () => {
      const remountRes = await latestHandle.submit({ id: "after-remount" });
      expect(remountRes).toMatchObject({ kind: "completed", status: 201 });
    });
    expect(latestHandle.outcome).toMatchObject({ kind: "completed", status: 201 });
    runtime.dispose();
  });

  it("F04-R1: useBoundedJobObservation handles StrictMode replay, Resource A->B, session/QueryClient replacement, unmount abort, and 403->resume suppression", async () => {
    let activeQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const strictLifecycle: string[] = [];
    const seenSignals: Array<{ resourceId: string; signal: AbortSignal }> = [];
    let latestState!: BoundedJobObservationState<TestTrainingJob>;

    const readStatus = vi.fn<
      (params: {
        readonly resourceId: string;
        readonly advertisedStatusUrl?: string | undefined;
        readonly signal: AbortSignal;
        readonly timeoutMs: number;
      }) => Promise<{ data: TestTrainingJob; requestId: string | null }>
    >();

    function ObservationProbe(props: {
      queryClient: QueryClient;
      session: SessionSnapshot;
      resourceId: string | null;
    }) {
      useEffect(() => {
        strictLifecycle.push("mount");
        return () => {
          strictLifecycle.push("cleanup");
        };
      }, []);

      const state = useBoundedJobObservation<TestTrainingJob>({
        session: props.session,
        service: "management",
        resourceKey: "training-job-detail",
        resourceId: props.resourceId,
        policy: TRAINING_JOB_OBSERVATION_POLICY,
        pollIntervalMs: 60_000,
        observationBudgetMs: 120_000,
        readStatus,
      });
      latestState = state;
      return (
        <div data-testid="obs-state">
          {state.detail?.job_id ?? "none"}|{String(state.suppressProtectedState)}
        </div>
      );
    }

    function renderObs(queryClient: QueryClient, session: SessionSnapshot, resourceId: string | null) {
      return (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <ObservationProbe
              queryClient={queryClient}
              session={session}
              resourceId={resourceId}
            />
          </QueryClientProvider>
        </StrictMode>
      );
    }

    // 1. Mount Resource A under real StrictMode
    readStatus.mockImplementation(async ({ resourceId, signal }) => {
      seenSignals.push({ resourceId, signal });
      return {
        data: {
          job_id: resourceId,
          state: "RUNNING",
          phase: "train",
          revision: 1,
          attempt_id: "att-1",
          status_url: `/mgmt/api/v1/training/jobs/${resourceId}`,
        },
        requestId: `req-${resourceId}`,
      };
    });

    await act(async () => {
      root = createRoot(dom!.container as unknown as Element);
      root.render(renderObs(activeQueryClient, makeSession(1), "job-A"));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(strictLifecycle).toEqual(["mount", "cleanup", "mount"]);
    expect(latestState.detail?.job_id).toBe("job-A");
    expect(latestState.timeline.length).toBeGreaterThan(0);

    // 2. Resource A -> Resource B isolates timeline & detail immediately
    await act(async () => {
      root!.render(renderObs(activeQueryClient, makeSession(1), "job-B"));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestState.detail?.job_id).toBe("job-B");
    expect(latestState.timeline).toHaveLength(1);
    expect(latestState.timeline[0]?.state).toBe("RUNNING");

    // 3. Session + QueryClient replacement switches cleanly without leaking Resource B cache
    const secondQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeQueryClient = secondQueryClient;
    await act(async () => {
      root!.render(renderObs(secondQueryClient, makeSession(2, "u-2"), "job-C"));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestState.detail?.job_id).toBe("job-C");

    // 4. Authorization denial (403) purges protected detail & explicit resume() keeps it suppressed
    //    until a fresh authorized identity-matching response succeeds!
    const deniedRecoveryDeferred = createDeferred<{
      data: TestTrainingJob;
      requestId: string | null;
    }>();
    readStatus
      .mockRejectedValueOnce(
        new TransportError({
          kind: "http_error",
          status: 403,
          errorCode: "FORBIDDEN",
          message: "Access revoked",
          requestId: "req-403",
          contentType: "application/json",
        }),
      )
      .mockImplementationOnce(async ({ resourceId, signal }) => {
        seenSignals.push({ resourceId, signal });
        return deniedRecoveryDeferred.promise;
      });

    // Trigger refetch under same resource by calling resume (after stop) or triggering denial
    await act(async () => {
      latestState.stop();
    });
    await act(async () => {
      latestState.resume();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestState.detail).toBeNull();
    expect(latestState.suppressProtectedState).toBe(true);
    expect(latestState.stopReason).toBe("auth_or_access_denied");
    expect(latestState.failure?.status).toBe(403);

    // Call explicit resume() -> MUST keep protected data suppressed while in-flight!
    await act(async () => {
      latestState.resume();
    });
    expect(latestState.detail).toBeNull();
    expect(latestState.suppressProtectedState).toBe(true);

    // Resolve with fresh authorized, identity-matching response -> restores detail cleanly!
    await act(async () => {
      deniedRecoveryDeferred.resolve({
        data: { job_id: "job-C", state: "SUCCEEDED", phase: "done", revision: 2, attempt_id: "att-1" },
        requestId: "req-recovered-C",
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(latestState.suppressProtectedState).toBe(false);
    expect(latestState.detail?.job_id).toBe("job-C");
    expect(latestState.detail?.state).toBe("SUCCEEDED");
    expect(latestState.stopReason).toBe("terminal_state");

    // 5. Unmount during an active read aborts signal cleanly
    const activeReadDeferred = createDeferred<{
      data: TestTrainingJob;
      requestId: string | null;
    }>();
    let activeReadSignal: AbortSignal | null = null;
    readStatus.mockImplementationOnce(async ({ signal }) => {
      activeReadSignal = signal;
      return activeReadDeferred.promise;
    });

    await act(async () => {
      root!.render(renderObs(secondQueryClient, makeSession(2, "u-2"), "job-D"));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(activeReadSignal).not.toBeNull();
    expect(activeReadSignal!.aborted).toBe(false);

    await act(async () => {
      root!.render(<StrictMode>{null}</StrictMode>);
    });
    expect(activeReadSignal!.aborted).toBe(true);
  });

  it("F05-R1: ConfigSchemaEditor synchronizes parent-driven draft replacements under the same schema while preserving incomplete numeric input and JSON transitions", async () => {
    const prepared = prepareConfigurationSchema({
      schema: BUILDER_2_SCHEMA,
      schemaIdentity: "builder:ebm-dataset-builder@2.0.0",
      envelopeMode: "direct",
    });
    expect(prepared.supported).toBe(true);
    if (!prepared.supported) return;

    let setExternalDraft!: (next: ConfigurationDraft) => void;
    let currentDraft!: ConfigurationDraft;

    function EditorHarness() {
      const [draft, setDraft] = useState<ConfigurationDraft>(() =>
        createConfigDraftFromExample(BUILDER_EXAMPLE_A, "builder:ebm-dataset-builder@2.0.0"),
      );
      setExternalDraft = setDraft;
      currentDraft = draft;
      return (
        <ConfigSchemaEditor
          prepared={prepared}
          draft={draft}
          onDraftChange={setDraft}
          testId="cfg-editor"
        />
      );
    }

    await act(async () => {
      root = createRoot(dom!.container as unknown as Element);
      root.render(
        <StrictMode>
          <EditorHarness />
        </StrictMode>,
      );
    });

    const segmentInput = () => dom!.container.findByTestId("field-configuration.segment_id")!;
    expect(segmentInput().value).toBe("1");

    // 1. Incomplete numeric input ("12abc" and "") is preserved without coercion and blocks submission
    await act(async () => {
      dom!.setInputValue(segmentInput(), "12abc");
    });
    expect(segmentInput().value).toBe("12abc");
    expect(evaluateConfigDraft(currentDraft, prepared).canSubmit).toBe(false);
    expect(dom!.container.findByTestId("cfg-editor-validation-status")?.textContent).toContain(
      "invalid",
    );

    await act(async () => {
      dom!.setInputValue(segmentInput(), "");
    });
    expect(segmentInput().value).toBe("");
    expect(evaluateConfigDraft(currentDraft, prepared).canSubmit).toBe(false);

    // 2. Valid user edit sets segment_id = 42
    await act(async () => {
      dom!.setInputValue(segmentInput(), "42");
    });
    expect(segmentInput().value).toBe("42");
    expect(
      (currentDraft.parsedValue as { configuration: { segment_id: number } }).configuration
        .segment_id,
    ).toBe(42);
    expect(evaluateConfigDraft(currentDraft, prepared).canSubmit).toBe(true);

    // 3. Parent replaces draft externally under the EXACT SAME schemaIdentity -> displayed field MUST agree (7, not stale 42)!
    await act(async () => {
      setExternalDraft(
        createConfigDraftFromExample(BUILDER_EXAMPLE_B, "builder:ebm-dataset-builder@2.0.0"),
      );
    });
    expect(segmentInput().value).toBe("7");
    expect(
      (currentDraft.parsedValue as { configuration: { segment_id: number } }).configuration
        .segment_id,
    ).toBe(7);

    // 4. Parent replaces an incomplete draft ("-") back to valid example B (7) -> stale "-" is cleared!
    await act(async () => {
      dom!.setInputValue(segmentInput(), "-");
    });
    expect(segmentInput().value).toBe("-");
    expect(evaluateConfigDraft(currentDraft, prepared).canSubmit).toBe(false);

    await act(async () => {
      setExternalDraft(
        createConfigDraftFromExample(BUILDER_EXAMPLE_B, "builder:ebm-dataset-builder@2.0.0"),
      );
    });
    expect(segmentInput().value).toBe("7");
    expect(evaluateConfigDraft(currentDraft, prepared).canSubmit).toBe(true);

    // 5. Parent resets non-canonical valid input ("07") back to canonical draft (7) -> displays "7"
    await act(async () => {
      dom!.setInputValue(segmentInput(), "07");
    });
    expect(segmentInput().value).toBe("07");
    await act(async () => {
      setExternalDraft(
        createConfigDraftFromExample(BUILDER_EXAMPLE_B, "builder:ebm-dataset-builder@2.0.0"),
      );
    });
    expect(segmentInput().value).toBe("7");

    // 6. Structured -> Raw JSON -> edit -> Structured displays updated value cleanly
    await act(async () => {
      dom!.clickElement(dom!.container.findByTestId("cfg-editor-mode-json")!);
    });
    const rawArea = dom!.container.findByTestId("cfg-editor-raw-json-input")!;
    expect(rawArea).not.toBeNull();

    const updatedJson = JSON.stringify(
      {
        ...BUILDER_EXAMPLE_B,
        configuration: { ...BUILDER_EXAMPLE_B.configuration, segment_id: 88 },
      },
      null,
      2,
    );
    await act(async () => {
      dom!.setInputValue(rawArea, updatedJson);
    });
    await act(async () => {
      dom!.clickElement(dom!.container.findByTestId("cfg-editor-mode-structured")!);
    });
    expect(segmentInput().value).toBe("88");
    expect(evaluateConfigDraft(currentDraft, prepared).canSubmit).toBe(true);
  });
});
