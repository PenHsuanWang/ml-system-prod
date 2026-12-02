/**
 * Real mounted React 19 `<StrictMode>` regression suite for:
 * - B1-F01: StrictMode effect replay preserves `usePredictionEndpoint` controller, draft edits,
 *   `useSyncExternalStore` updates, duplicate-submit locking, and final unmount cancellation.
 * - B1-F02: Confirmed authorization loss (`403`, `404`, capability revocation) immediately
 *   clears protected draft & execution state, aborts in-flight predictions, discards late
 *   responses, and never resurfaces revoked execution results on recovery.
 * - B1-F06: Failed stale-contract refresh transitions cleanly to `refresh_failed`, recovers
 *   in a single outer `refetchDetail()` action to `awaiting_review`, requires explicit review
 *   acknowledgement, and never gets stuck in `refreshing`.
 */

import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import { createFrontendRuntime, type FrontendRuntime } from "../src/app/sessionRuntime";
import {
  usePredictionEndpoint,
  type UsePredictionEndpointResult,
} from "../src/shared/prediction/predictionController";
import type { PredictionCapabilityGate } from "../src/shared/prediction/provenance";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";
import { makeSyntheticMlpEndpointDetail } from "./portalFixtures";

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200, requestId = "req-strict-1"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

/**
 * Minimal zero-dependency DOM shim sufficient for React 19 `createRoot` + `<StrictMode>` + `act`
 * in Node Vitest without introducing jsdom/happy-dom dependencies.
 */
class MiniNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly tagName?: string;
  readonly childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  ownerDocument: MiniDocument | null = null;
  nodeValue: string | null = null;
  textContent = "";
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<unknown>>();

  constructor(nodeType: number, nodeName: string, doc: MiniDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    if (nodeType === 1) {
      this.tagName = nodeName.toUpperCase();
    }
    this.ownerDocument = doc;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: MiniNode, before: MiniNode | null): MiniNode {
    if (!before) return this.appendChild(child);
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx >= 0) {
      this.childNodes.splice(idx, 0, child);
    } else {
      this.childNodes.push(child);
    }
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: unknown): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: unknown): void {
    this.listeners.get(type)?.delete(listener);
  }

  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MiniDocument extends MiniNode {
  readonly documentElement: MiniNode;
  readonly body: MiniNode;
  readonly defaultView: unknown;

  constructor(win: unknown) {
    super(9, "#document", null);
    this.defaultView = win;
    this.documentElement = new MiniNode(1, "HTML", this);
    this.body = new MiniNode(1, "BODY", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }

  createElementNS(_ns: string, tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }

  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, "#text", this);
    node.nodeValue = String(text);
    node.textContent = String(text);
    return node;
  }

  createComment(text: string): MiniNode {
    const node = new MiniNode(8, "#comment", this);
    node.nodeValue = String(text);
    return node;
  }
}

interface InstalledDom {
  readonly container: MiniNode;
  readonly cleanup: () => void;
}

function installMiniDom(): InstalledDom {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g["window"];
  const prevDocument = g["document"];
  const prevActEnv = g["IS_REACT_ACT_ENVIRONMENT"];
  const prevElement = g["Element"];
  const prevNode = g["Node"];

  class MiniIFrameElement extends MiniNode {}
  const win: Record<string, unknown> = {
    location: { origin: ORIGIN, pathname: "/portal", search: "" },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    navigator: globalThis.navigator,
    HTMLElement: MiniNode,
    HTMLIFrameElement: MiniIFrameElement,
  };
  const doc = new MiniDocument(win);
  win["document"] = doc;
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  g["window"] = win;
  g["document"] = doc;
  g["Element"] = MiniNode;
  g["Node"] = MiniNode;
  g["IS_REACT_ACT_ENVIRONMENT"] = true;

  return {
    container,
    cleanup: () => {
      if (prevWindow === undefined) delete g["window"];
      else g["window"] = prevWindow;
      if (prevDocument === undefined) delete g["document"];
      else g["document"] = prevDocument;
      if (prevActEnv === undefined) delete g["IS_REACT_ACT_ENVIRONMENT"];
      else g["IS_REACT_ACT_ENVIRONMENT"] = prevActEnv;
      if (prevElement === undefined) delete g["Element"];
      else g["Element"] = prevElement;
      if (prevNode === undefined) delete g["Node"];
      else g["Node"] = prevNode;
    },
  };
}

async function createAuthedRuntime(customFetch: typeof fetch): Promise<FrontendRuntime> {
  const runtime = createFrontendRuntime({
    origin: ORIGIN,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/identity/login")) {
        return jsonRes({ access_token: "tok-strict-test", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/identity/me")) {
        return jsonRes({
          user_id: "u-strict-1",
          tenant_id: "tenant-alpha",
          username: "alpha_predictor",
          permissions: ["ml.predict"],
        });
      }
      if (url.endsWith("/identity/logout")) {
        return new Response(null, { status: 204 });
      }
      return customFetch(input, init);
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
      sign_in: "Use POST /mgmt/api/v1/identity/login",
    },
    null,
  );
  await runtime.sessionManager.login(
    {
      tenant_id: "tenant-alpha",
      username: "alpha_predictor",
      password: "synthetic-password-123",
    },
    { requireDiscoveredIdentity: true },
  );
  return runtime;
}

async function waitForCondition(predicate: () => boolean, maxAttempts = 25): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

interface HarnessProps {
  readonly runtime: FrontendRuntime;
  readonly endpointId: string | null;
  readonly capabilityGate: PredictionCapabilityGate;
  readonly discoveryAuthorized?: boolean | undefined;
  readonly onEngine: (engine: UsePredictionEndpointResult) => void;
  readonly onEffectProbe?: (kind: "mount" | "cleanup") => void;
}

function PredictionHookHarness(props: HarnessProps) {
  const { runtime, endpointId, capabilityGate, discoveryAuthorized, onEngine, onEffectProbe } =
    props;
  const session = runtime.sessionManager.getSnapshot();

  useEffect(() => {
    onEffectProbe?.("mount");
    return () => {
      onEffectProbe?.("cleanup");
    };
  }, [onEffectProbe]);

  const engine = usePredictionEndpoint({
    runtime,
    session,
    endpointId,
    predictionCapabilityGate: capabilityGate,
    discoveryAuthorized,
  });
  onEngine(engine);

  return (
    <div>
      <span>{engine.detail?.endpoint_id ?? "no-detail"}</span>
      <span>{engine.state.staleState}</span>
      <span>{engine.state.execution?.requestId ?? "no-exec"}</span>
    </div>
  );
}

describe("B1-F01 / B1-F02 / B1-F06: Real mounted React <StrictMode> lifecycle, authorization loss, and stale-contract recovery", () => {
  let activeDom: InstalledDom | null = null;
  let activeRoot: Root | null = null;
  let activeRuntime: FrontendRuntime | null = null;

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    activeRuntime?.dispose();
    activeRuntime = null;
    activeDom?.cleanup();
    activeDom = null;
  });

  it("B1-F01: survives React <StrictMode> effect replay cleanly for draft init, edits, submission, duplicate-click lock, and unmount abort", async () => {
    activeDom = installMiniDom();
    const mlp = makeSyntheticMlpEndpointDetail();
    let predictCalls = 0;
    let abortedOnUnmount = false;
    let releaseSecondPredict: ((res: Response) => void) | null = null;

    activeRuntime = await createAuthedRuntime(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/prediction/endpoints/${mlp.endpoint_id}`)) {
        return jsonRes(mlp, 200, "req-det-strict");
      }
      if (url.endsWith("/prediction/predict")) {
        predictCalls += 1;
        if (predictCalls === 1) {
          return jsonRes(
            {
              predictions: [{ class_id: 1, label: "positive", score: 0.88, score_kind: "uncalibrated_softmax" }],
              provenance: {
                endpoint_id: mlp.endpoint_id,
                deployment_id: mlp.deployment_id,
                generation: mlp.generation,
                registered_model: mlp.registered_model,
                model_version: mlp.model_version,
                input_schema_version: "1",
                spec_digest: "e".repeat(64),
                manifest_digest: mlp.manifest_digest,
                pod_uid: "",
              },
              request_id: "req-strict-pred-1",
            },
            200,
            "req-strict-pred-1",
          );
        }
        return await new Promise<Response>((resolve, reject) => {
          releaseSecondPredict = resolve;
          init?.signal?.addEventListener("abort", () => {
            abortedOnUnmount = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonRes({});
    });

    let latestEngine: UsePredictionEndpointResult | null = null;
    let effectMounts = 0;
    let effectCleanups = 0;
    const probe = (kind: "mount" | "cleanup") => {
      if (kind === "mount") effectMounts += 1;
      else effectCleanups += 1;
    };

    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <PredictionHookHarness
              runtime={activeRuntime!}
              endpointId={mlp.endpoint_id}
              capabilityGate="available"
              discoveryAuthorized={true}
              onEngine={(eng) => {
                latestEngine = eng;
              }}
              onEffectProbe={probe}
            />
          </QueryClientProvider>
        </StrictMode>,
      );
    });
    await waitForCondition(() => latestEngine?.detail !== null && latestEngine?.state.draft !== null);

    // Confirm real React 19 <StrictMode> double-mount / cleanup / re-setup actually ran!
    expect(effectMounts).toBe(2);
    expect(effectCleanups).toBe(1);

    // Draft initialized and editable after StrictMode replay
    expect(latestEngine!.detail?.endpoint_id).toBe(mlp.endpoint_id);
    expect(latestEngine!.state.draft).not.toBeNull();
    expect(latestEngine!.canSubmit).toBe(true);

    // Interactive edit propagates through useSyncExternalStore after StrictMode replay
    await act(async () => {
      latestEngine!.updateInstanceField(0, "features", "sensor_a", 0.91);
    });
    expect(latestEngine!.state.draft?.rawText).toContain("0.91");
    expect(latestEngine!.evaluated?.canSubmit).toBe(true);

    // Explicit submission works & duplicate synchronous click fires only 1 POST
    await act(async () => {
      const p1 = latestEngine!.submitPrediction();
      const p2 = latestEngine!.submitPrediction();
      await Promise.all([p1, p2]);
    });
    expect(predictCalls).toBe(1);
    expect(latestEngine!.state.execution?.requestId).toBe("req-strict-pred-1");

    // Start second in-flight prediction and unmount -> must abort via AbortController
    let pendingSubmit: Promise<void> | null = null;
    await act(async () => {
      pendingSubmit = latestEngine!.submitPrediction();
    });
    await waitForCondition(() => releaseSecondPredict !== null);
    expect(predictCalls).toBe(2);
    expect(releaseSecondPredict).not.toBeNull();

    await act(async () => {
      activeRoot!.unmount();
      activeRoot = null;
      await pendingSubmit;
    });
    expect(abortedOnUnmount).toBe(true);
  });

  it("B1-F02: clears protected execution state on 403/404, aborts in-flight prediction on authorization loss, rejects late response, and never resurfaces revoked results on recovery", async () => {
    activeDom = installMiniDom();
    const mlp = makeSyntheticMlpEndpointDetail();
    let detailMode: "ok" | "403" | "404" = "ok";
    let inFlightPredictAborted = false;
    let releaseInFlightPredict: ((res: Response) => void) | null = null;
    let predictCount = 0;

    activeRuntime = await createAuthedRuntime(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/prediction/endpoints/${mlp.endpoint_id}`)) {
        if (detailMode === "403") {
          return jsonRes({ code: "FORBIDDEN", message: "Permission revoked" }, 403, "req-403-det");
        }
        if (detailMode === "404") {
          return jsonRes({ code: "NOT_FOUND", message: "Endpoint invisible" }, 404, "req-404-det");
        }
        return jsonRes(mlp, 200, "req-200-det");
      }
      if (url.endsWith("/prediction/predict")) {
        predictCount += 1;
        if (predictCount === 1) {
          return jsonRes(
            {
              predictions: [{ class_id: 1, label: "positive", score: 0.77, score_kind: "uncalibrated_softmax" }],
              provenance: {
                endpoint_id: mlp.endpoint_id,
                deployment_id: mlp.deployment_id,
                generation: mlp.generation,
                registered_model: mlp.registered_model,
                model_version: mlp.model_version,
                input_schema_version: "1",
                spec_digest: "e".repeat(64),
                manifest_digest: mlp.manifest_digest,
                pod_uid: "",
              },
              request_id: "req-auth-ok-1",
            },
            200,
            "req-auth-ok-1",
          );
        }
        return await new Promise<Response>((resolve) => {
          releaseInFlightPredict = resolve;
          init?.signal?.addEventListener("abort", () => {
            inFlightPredictAborted = true;
          });
        });
      }
      return jsonRes({});
    });

    let latestEngine: UsePredictionEndpointResult | null = null;
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    const renderWith = async (
      discoveryAuthorized: boolean,
      capabilityGate: PredictionCapabilityGate = "available",
    ) => {
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <PredictionHookHarness
                runtime={activeRuntime!}
                endpointId={mlp.endpoint_id}
                capabilityGate={capabilityGate}
                discoveryAuthorized={discoveryAuthorized}
                onEngine={(eng) => {
                  latestEngine = eng;
                }}
              />
            </QueryClientProvider>
          </StrictMode>,
        );
      });
    };

    // 1. Authorized baseline + successful prediction
    await renderWith(true);
    await waitForCondition(() => latestEngine?.detail !== null && latestEngine?.state.draft !== null);
    expect(latestEngine!.detail?.endpoint_id).toBe(mlp.endpoint_id);
    await act(async () => {
      await latestEngine!.submitPrediction();
    });
    expect(latestEngine!.state.execution?.requestId).toBe("req-auth-ok-1");

    // 2. Subsequent 403 detail refetch MUST clear protected detail, draft, AND execution result
    detailMode = "403";
    await act(async () => {
      await latestEngine!.refetchDetail();
    });
    await waitForCondition(() => latestEngine?.detailFailure?.status === 403);
    expect(latestEngine!.detail).toBeNull();
    expect(latestEngine!.detailFailure?.status).toBe(403);
    expect(latestEngine!.state.execution).toBeNull();
    expect(latestEngine!.state.draft).toBeNull();

    // 3. Recovery to 200 MUST NOT resurface the previously revoked execution result
    detailMode = "ok";
    await act(async () => {
      await latestEngine!.refetchDetail();
    });
    await waitForCondition(() => latestEngine?.detail !== null && latestEngine?.state.draft !== null);
    expect(latestEngine!.detail?.endpoint_id).toBe(mlp.endpoint_id);
    expect(latestEngine!.state.execution).toBeNull();

    // 4. Endpoint invisibility (404) after cached read clears detail & draft
    detailMode = "404";
    await act(async () => {
      await latestEngine!.refetchDetail();
    });
    await waitForCondition(() => latestEngine?.detailFailure?.status === 404);
    expect(latestEngine!.detail).toBeNull();
    expect(latestEngine!.detailFailure?.status).toBe(404);
    expect(latestEngine!.state.draft).toBeNull();

    // 5. Authorization loss DURING an in-flight prediction aborts it & discards late response
    detailMode = "ok";
    await act(async () => {
      await latestEngine!.refetchDetail();
    });
    await waitForCondition(() => latestEngine?.detail !== null && latestEngine?.canSubmit === true);
    let inFlightPromise: Promise<void> | null = null;
    await act(async () => {
      inFlightPromise = latestEngine!.submitPrediction();
    });
    await waitForCondition(() => releaseInFlightPredict !== null);
    expect(predictCount).toBe(2);
    expect(releaseInFlightPredict).not.toBeNull();

    // Revoke discovery capability mid-flight
    await renderWith(false, "denied");
    expect(inFlightPredictAborted).toBe(true);
    expect(latestEngine!.state.execution).toBeNull();

    // Even if transport resolves late after abort, controller discards it
    await act(async () => {
      releaseInFlightPredict!(
        jsonRes({
          predictions: [{ class_id: 1, label: "positive", score: 0.99, score_kind: "uncalibrated_softmax" }],
          provenance: {
            endpoint_id: mlp.endpoint_id,
            deployment_id: mlp.deployment_id,
            generation: mlp.generation,
            registered_model: mlp.registered_model,
            model_version: mlp.model_version,
            input_schema_version: "1",
            spec_digest: "e".repeat(64),
            manifest_digest: mlp.manifest_digest,
            pod_uid: "",
          },
          request_id: "req-late-unauthorized",
        }),
      );
      await inFlightPromise;
    });
    expect(latestEngine!.state.execution).toBeNull();

    // Re-authorizing does not leak the discarded late response
    await renderWith(true, "available");
    expect(latestEngine!.state.execution).toBeNull();
  });

  it("B1-F06: recovers from failed stale-contract refresh in a single refetchDetail() call to awaiting_review and unlocks only after explicit review", async () => {
    activeDom = installMiniDom();
    const mlpGen1 = makeSyntheticMlpEndpointDetail({ generation: 1 });
    const mlpGen2 = makeSyntheticMlpEndpointDetail({
      generation: 2,
      deployment_id: "dep-mlp-002",
      model_version: "4",
      manifest_digest: "f".repeat(64),
    });
    let detailPhase: "gen1" | "fail" | "gen2" = "gen1";

    activeRuntime = await createAuthedRuntime(async (input) => {
      const url = String(input);
      if (url.endsWith(`/prediction/endpoints/${mlpGen1.endpoint_id}`)) {
        if (detailPhase === "gen1") {
          return jsonRes(mlpGen1, 200, "req-det-gen1");
        }
        if (detailPhase === "fail") {
          // Return non-retryable 500 during stale refresh so executeReadWithRetry fails immediately
          return jsonRes(
            { code: "INTERNAL_ERROR", message: "Temporary storage fault" },
            500,
            "req-det-fail",
          );
        }
        return jsonRes(mlpGen2, 200, "req-det-gen2");
      }
      if (url.endsWith("/prediction/predict")) {
        return jsonRes(
          {
            predictions: [{ class_id: 0, label: "negative", score: 0.64, score_kind: "uncalibrated_softmax" }],
            provenance: {
              endpoint_id: mlpGen1.endpoint_id,
              deployment_id: "dep-mlp-002",
              generation: 2, // Mismatch vs discovered gen 1!
              registered_model: mlpGen1.registered_model,
              model_version: "4",
              input_schema_version: "1",
              spec_digest: "e".repeat(64),
              manifest_digest: "f".repeat(64),
              pod_uid: "",
            },
            request_id: "req-gen-mismatch-1",
          },
          200,
          "req-gen-mismatch-1",
        );
      }
      return jsonRes({});
    });

    let latestEngine: UsePredictionEndpointResult | null = null;
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <PredictionHookHarness
              runtime={activeRuntime!}
              endpointId={mlpGen1.endpoint_id}
              capabilityGate="available"
              discoveryAuthorized={true}
              onEngine={(eng) => {
                latestEngine = eng;
              }}
            />
          </QueryClientProvider>
        </StrictMode>,
      );
    });
    await waitForCondition(() => latestEngine?.detail?.generation === 1 && latestEngine?.canSubmit === true);

    expect(latestEngine!.detail?.generation).toBe(1);

    // 1. Prediction returns gen 2 -> triggers automatic detail refresh -> refresh fails -> refresh_failed
    detailPhase = "fail";
    await act(async () => {
      await latestEngine!.submitPrediction();
    });
    await waitForCondition(() => latestEngine?.state.staleState === "refresh_failed");

    expect(latestEngine!.state.staleState).toBe("refresh_failed");
    expect(latestEngine!.detail).toBeNull(); // Unavailable detail hidden
    expect(latestEngine!.state.execution?.result.provenance.generation).toBe(2); // Authorized prior provenance preserved!
    expect(latestEngine!.canSubmit).toBe(false);

    // 2. Single outer page `refetchDetail()` succeeds with gen 2 -> directly transitions to awaiting_review!
    detailPhase = "gen2";
    await act(async () => {
      await latestEngine!.refetchDetail();
    });
    await waitForCondition(() => latestEngine?.detail?.generation === 2 && latestEngine?.state.staleState === "awaiting_review");

    expect(latestEngine!.detail?.generation).toBe(2);
    expect(latestEngine!.state.staleState).toBe("awaiting_review");
    expect(latestEngine!.state.execution?.result.provenance.generation).toBe(2);
    expect(latestEngine!.state.execution?.discoveredAtSubmit.generation).toBe(1);
    expect(latestEngine!.canSubmit).toBe(false); // Still blocked until explicit review!

    // 3. Explicit user acknowledgement unlocks submission against refreshed gen 2 contract
    await act(async () => {
      latestEngine!.acknowledgeRefreshedContract();
    });
    expect(latestEngine!.state.staleState).toBe("fresh");
    expect(latestEngine!.canSubmit).toBe(true);

    // R03: Because execution ran on mismatched gen 2 vs discovered gen 1, executionContractContext
    // must NOT carry gen 1's outputSemantics or gen 2's refreshed contract!
    expect(latestEngine!.state.execution?.executionContractContext).toEqual({
      outputSchemaVersion: null,
      inputSchemaVersion: "1",
      outputSemantics: null,
    });
  });

  it("R02: evicts only affected endpoint-detail cache on capability loss, preserves unrelated session queries, and requires an authoritative GET upon restoration", async () => {
    activeDom = installMiniDom();
    const mlp = makeSyntheticMlpEndpointDetail({ generation: 1 });
    const mlpAfterRestore = makeSyntheticMlpEndpointDetail({ generation: 3, model_version: "9" });
    let detailRequestCount = 0;
    let holdRestoredGet = false;
    let releaseRestoredGet: ((res: Response) => void) | null = null;

    activeRuntime = await createAuthedRuntime(async (input) => {
      const url = String(input);
      if (url.endsWith(`/prediction/endpoints/${mlp.endpoint_id}`)) {
        detailRequestCount += 1;
        if (holdRestoredGet) {
          return await new Promise<Response>((resolve) => {
            releaseRestoredGet = resolve;
          });
        }
        return jsonRes(mlp, 200, `req-r02-${detailRequestCount}`);
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    const principal = session.principal!;
    const queryClient = activeRuntime.queryCache.getSnapshot().client;

    const detailQueryKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "prediction",
      "endpoint-detail",
      [mlp.endpoint_id],
    );
    const unrelatedMgmtKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "management",
      "overview-datasets",
      [10],
    );
    const unrelatedPayload = { items: [{ dataset_id: "dataset-demo" }] };
    let mgmtObservedData: typeof unrelatedPayload | undefined;

    function UnrelatedMgmtObserver(): null {
      const mgmtQuery = useQuery({
        queryKey: unrelatedMgmtKey,
        queryFn: async () => unrelatedPayload,
        staleTime: 60_000,
      });
      mgmtObservedData = mgmtQuery.data;
      return null;
    }

    let latestEngine: UsePredictionEndpointResult | null = null;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    const renderWith = async (discoveryAuthorized: boolean) => {
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <UnrelatedMgmtObserver />
              <PredictionHookHarness
                runtime={activeRuntime!}
                endpointId={mlp.endpoint_id}
                capabilityGate="available"
                discoveryAuthorized={discoveryAuthorized}
                onEngine={(eng) => {
                  latestEngine = eng;
                }}
              />
            </QueryClientProvider>
          </StrictMode>,
        );
      });
    };

    // 1. Authorized baseline populates both endpoint-detail and unrelated Management caches
    await renderWith(true);
    await waitForCondition(
      () => latestEngine?.detail?.generation === 1 && mgmtObservedData !== undefined,
    );
    expect(queryClient.getQueryData(detailQueryKey)).toBeDefined();
    expect(queryClient.getQueryData(unrelatedMgmtKey)).toEqual(unrelatedPayload);

    // 2. Capability loss within the SAME authenticated session evicts endpoint-detail cache
    //    WITHOUT disturbing unrelated Management session queries
    await renderWith(false);
    await waitForCondition(() => queryClient.getQueryData(detailQueryKey) === undefined);
    expect(queryClient.getQueryData(detailQueryKey)).toBeUndefined();
    const evictedQuery = queryClient.getQueryCache().find({ queryKey: detailQueryKey, exact: true });
    if (evictedQuery !== undefined) {
      expect(evictedQuery.state.status).toBe("pending");
      expect(evictedQuery.state.data).toBeUndefined();
      expect(evictedQuery.state.dataUpdateCount).toBe(0);
      expect(evictedQuery.state.dataUpdatedAt).toBe(0);
    }
    expect(queryClient.getQueryData(unrelatedMgmtKey)).toEqual(unrelatedPayload);
    expect(mgmtObservedData).toEqual(unrelatedPayload);

    // 3. Restoring capability within the same session MUST NOT render stale cached data
    //    before the fresh authoritative GET completes
    holdRestoredGet = true;
    await renderWith(true);
    await waitForCondition(() => releaseRestoredGet !== null);
    expect(latestEngine!.detail).toBeNull();
    expect(latestEngine!.detailPending).toBe(true);

    // 4. Only once authoritative GET succeeds does fresh data appear
    await act(async () => {
      releaseRestoredGet!(jsonRes(mlpAfterRestore, 200, "req-r02-restored"));
    });
    await waitForCondition(() => latestEngine?.detail?.generation === 3);
    expect(latestEngine!.detail?.model_version).toBe("9");
  });
});
