/**
 * FE-PR10 (B5) Mounted React 19 <StrictMode> Behavioral & Mutation Safety Regression Suite
 * covering B5-V01..V52 across Model Registry Explorer, Binding Detail, Binding Digest Lookup,
 * Published Contract Inspector (MLP, EBM, partial usage), Model Lineage (complete -> incomplete
 * transition), Persisted Evaluation Evidence, Explicit Human Approval (no Idempotency-Key,
 * confirmation invalidation, duplicate lock, HTTP 201), Non-idempotent Approval Recovery across
 * SPA navigation, Authorization Loss, Reviewed Closure, and B6 Deployment Handoff.
 */

import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import type {
  ModelApprovalRecord,
  ModelBindingSummary,
  ModelContractResponse,
  ModelLineageResponse,
  TrainingEvaluation,
} from "../src/api/management/client";
import { App } from "../src/app/App";
import { CapabilitiesProvider } from "../src/app/CapabilitiesContext";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { RouterProvider } from "../src/app/router";
import { createFrontendRuntime, type FrontendRuntime } from "../src/app/sessionRuntime";
import { ModelBindingDetail } from "../src/features/model-registry/ModelBindingDetail";
import { ModelRegistryPage } from "../src/features/model-registry/ModelRegistryPage";
import {
  ModelApprovalStatusBanner,
  useModelApprovalMutation,
} from "../src/features/model-registry/approvalMutation";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";
import {
  installReactStrictModeDom,
  TestElement,
  type InstalledTestDom,
} from "./helpers/reactStrictModeDom";

const ORIGIN = "http://127.0.0.1:8080";
const D_MAN_1 = "1".repeat(64);
const D_BND_1 = "2".repeat(64);
const D_MAN_2 = "3".repeat(64);
const D_BND_2 = "4".repeat(64);
const D_DS_1 = "5".repeat(64);
const D_DS_BAD = "6".repeat(64);
const D_REP_1 = "7".repeat(64);
const D_REP_2 = "8".repeat(64);
const D_CTR_1 = "9".repeat(64);
const D_SPEC_1 = "a".repeat(64);

function jsonRes(body: unknown, status = 200, requestId = "req-b5-1"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function findByTestId(root: TestElement, testId: string): TestElement | null {
  if (root.getAttribute("data-testid") === testId) {
    return root;
  }
  for (const child of root.childNodes) {
    if (child instanceof TestElement) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
  }
  return null;
}

function changeField(el: TestElement, value: string): void {
  el.value = value;
  const propsKey = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
  if (!propsKey) {
    throw new Error("React props key not found on field element");
  }
  const props = (el as unknown as Record<string, Record<string, unknown>>)[propsKey];
  const onChange = props?.["onChange"];
  if (typeof onChange !== "function") {
    throw new Error("onChange handler not found on field element");
  }
  (onChange as (event: unknown) => void)({
    target: { value },
    currentTarget: { value },
  });
}

function submitForm(formEl: TestElement): void {
  const propsKey = Object.keys(formEl).find((key) => key.startsWith("__reactProps$"));
  if (!propsKey) {
    throw new Error("React props key not found on form element");
  }
  const props = (formEl as unknown as Record<string, Record<string, unknown>>)[propsKey];
  const onSubmit = props?.["onSubmit"];
  if (typeof onSubmit !== "function") {
    throw new Error("onSubmit handler not found on form element");
  }
  (onSubmit as (event: unknown) => void)({
    preventDefault() {},
    stopPropagation() {},
    target: formEl,
    currentTarget: formEl,
  });
}

async function waitForCondition(
  check: () => boolean,
  timeoutMs = 4000,
  debug?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error(`Timed out waiting for condition${debug ? `: ${debug()}` : ""}`);
}

function makeDualCapabilities(
  mgmtCapIds: readonly string[],
  predCapIds: readonly string[] = [],
  mgmtStatus: "available" | "forbidden" | "unavailable" = "available",
): DualCapabilityState {
  const mgmtItems = mgmtCapIds.map((id) => ({
    id,
    method: "GET" as const,
    url: `/mgmt/api/v1/${id}`,
    description: id,
    known: true,
    exposedInProxy: true,
  }));
  const predItems = predCapIds.map((id) => ({
    id,
    method: "GET" as const,
    url: `/gateway/api/v1/${id}`,
    description: id,
    known: true,
    exposedInProxy: true,
  }));
  return {
    management:
      mgmtStatus === "available"
        ? { status: "available", items: mgmtItems, requestId: "req-cap-m" }
        : mgmtStatus === "forbidden"
          ? {
              status: "forbidden",
              failure: {
                service: "management",
                status: 403,
                code: "FORBIDDEN",
                message: "Forbidden",
                requestId: "req-cap-403",
                retryable: false,
                retryAfterSeconds: null,
                outcome: "rejected",
                isCursorError: false,
                causeKind: "http_error",
              },
            }
          : {
              status: "unavailable",
              failure: {
                service: "management",
                status: 503,
                code: "DEPENDENCY_UNAVAILABLE",
                message: "Unavailable",
                requestId: "req-cap-503",
                retryable: true,
                retryAfterSeconds: null,
                outcome: "unavailable",
                isCursorError: false,
                causeKind: "http_error",
              },
            },
    prediction:
      predItems.length > 0
        ? { status: "available", items: predItems, requestId: "req-cap-p" }
        : { status: "empty", items: [], requestId: "req-cap-p" },
  };
}

const BINDING_1: ModelBindingSummary = {
  binding_id: "bind-ebm-1",
  registered_name: "ebm-demo",
  model_version: "v1",
  manifest_digest: D_MAN_1,
  binding_digest: D_BND_1,
};

const BINDING_2: ModelBindingSummary = {
  binding_id: "bind-mlp-2",
  registered_name: "mlp-demo",
  model_version: "v2",
  manifest_digest: D_MAN_2,
  binding_digest: D_BND_2,
};

const EBM_CONTRACT: ModelContractResponse = {
  binding_id: "bind-ebm-1",
  manifest_digest: D_MAN_1,
  status: "complete",
  contract: {
    contract_version: "prediction-contract-v1",
    input_schema_version: "ebm-tensor-v1",
    output_schema_version: "ebm-score-v1",
    input_schema: {
      type: "object",
      required: ["instances"],
      properties: {
        instances: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            required: ["features"],
            properties: {
              features: {
                type: "array",
                minItems: 2,
                maxItems: 2,
                items: { type: "array", minItems: 3, maxItems: 3, items: { type: "number" } },
              },
            },
          },
        },
      },
    },
    output_schema: { type: "object" },
    request_example: {
      instances: [{ features: [[1, 2, 3], [4, 5, 6]] }],
      signal_order: ["sig_a", "sig_b"],
      pad_order: ["P1", "P2", "P3"],
    },
    input_units: { sig_a: "mV", sig_b: null },
    limits: { max_batch: 8, max_body_bytes: 65536 },
    preprocessing: { normalization: "zscore" },
    output_semantics: { score_kind: "wafer_score" },
    registry_backend: "local",
  },
  contract_digest: D_CTR_1,
  usage: {
    display_name: "EBM Demo",
    purpose: "Synthetic EBM scoring",
    applicable_conditions: "Synthetic tests only",
    usage_notes: "Non-production",
    support_info: "ml-platform@example.invalid",
  },
  usage_revision: 2,
};

const MLP_PARTIAL_CONTRACT: ModelContractResponse = {
  binding_id: "bind-ebm-1",
  manifest_digest: D_MAN_1,
  status: "incomplete",
  contract: {
    contract_version: "prediction-contract-v1",
    input_schema_version: "mlp-features-v1",
    output_schema_version: "mlp-class-v1",
    input_schema: {
      type: "object",
      required: ["instances"],
      properties: {
        instances: {
          type: "array",
          items: {
            type: "object",
            properties: { sensor_a: { type: "number" }, sensor_b: { type: "number" } },
          },
        },
      },
    },
    output_schema: { type: "object" },
    request_example: { instances: [{ sensor_a: 0.5, sensor_b: -0.2 }] },
    input_units: { sensor_a: null, sensor_b: "Pa" },
    limits: { max_batch: 32, max_body_bytes: 65536 },
    preprocessing: { scaling: "none" },
    output_semantics: { score_kind: "class_probability" },
    registry_backend: "mlflow",
  },
  contract_digest: D_CTR_1,
  usage: null,
  usage_revision: null,
};

const COMPLETE_LINEAGE: ModelLineageResponse = {
  binding_id: "bind-ebm-1",
  manifest_digest: D_MAN_1,
  run_id: "run-ebm-77",
  status: "complete",
  training: {
    job_id: "train-job-77",
    attempt_id: "att-77",
    attempt_number: 1,
    spec_digest: D_SPEC_1,
    recipe_id: "ebm_poc_replay_v1",
    recipe_version: "1.0.0",
  },
  dataset: {
    id: "ebm-ds",
    version: "v1",
    content_digest: D_DS_1,
  },
};

const EVAL_APPROVED: TrainingEvaluation = {
  evaluation_id: "eval-pass-1",
  model_binding_id: "bind-ebm-1",
  manifest_digest: D_MAN_1,
  dataset_digest: D_DS_1,
  policy_version: "ebm-policy-v1",
  evaluator_version: "ebm-eval-v1",
  decision: "APPROVED_BY_POLICY",
  metrics: {
    accuracy: null,
    samples: 200,
    lots: 4,
    cdf_anchor_smooth_l1: 0.03,
    lot_mean_raw_score_cdf_pearson: 0.94,
    quality_policy_configured: true,
  },
  report_digest: D_REP_1,
  created_at: 1_760_001_000,
};

const EVAL_REJECTED: TrainingEvaluation = {
  evaluation_id: "eval-fail-2",
  model_binding_id: "bind-ebm-1",
  manifest_digest: D_MAN_1,
  dataset_digest: D_DS_1,
  policy_version: "ebm-policy-v1",
  evaluator_version: "ebm-eval-v1",
  decision: "REJECTED_BY_POLICY",
  metrics: {
    accuracy: null,
    samples: 200,
    quality_policy_configured: true,
  },
  report_digest: D_REP_2,
  created_at: 1_760_000_500,
};

const EXISTING_APPROVAL_STAGING: ModelApprovalRecord = {
  approval_id: "appr-existing-1",
  model_binding_id: "bind-ebm-1",
  evaluation_id: "eval-pass-1",
  report_digest: D_REP_1,
  binding_digest: D_BND_1,
  environment: "staging",
  created_at: 1_760_002_000,
};

async function createAuthedRuntime(
  fetchImpl: typeof fetch,
  permissions: string[],
  userId = "user-gov-1",
): Promise<FrontendRuntime> {
  const runtime = createFrontendRuntime({
    origin: ORIGIN,
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/identity/login")) {
        return jsonRes({
          access_token: "tok-b5",
          token_type: "bearer",
          expires_in: 3600,
        });
      }
      if (url.endsWith("/api/v1/identity/me")) {
        return jsonRes({
          tenant_id: "tenant-a",
          user_id: userId,
          username: "governor",
          permissions,
        });
      }
      if (url.endsWith("/api/v1/identity/logout")) {
        return new Response(null, { status: 204 });
      }
      return fetchImpl(input, init);
    },
  });
  await runtime.sessionManager.login(
    {
      tenant_id: "tenant-a",
      username: "governor",
      password: "synthetic-password",
    },
    { requireDiscoveredIdentity: false },
  );
  return runtime;
}

function installDomWithLocation(): InstalledTestDom {
  const dom = installReactStrictModeDom();
  const g = globalThis as Record<string, unknown>;
  const prevLocation = g["location"];
  const prevHistory = g["history"];
  const prevAddEventListener = g["addEventListener"];
  const prevRemoveEventListener = g["removeEventListener"];
  g["location"] = { origin: ORIGIN, pathname: "/studio/models", search: "" };
  g["history"] = {
    pushState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (typeof url === "string") {
        const parsed = new URL(url, ORIGIN);
        g["location"] = { origin: ORIGIN, pathname: parsed.pathname, search: parsed.search };
      }
    },
    replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (typeof url === "string") {
        const parsed = new URL(url, ORIGIN);
        g["location"] = { origin: ORIGIN, pathname: parsed.pathname, search: parsed.search };
      }
    },
  };
  g["addEventListener"] = () => {};
  g["removeEventListener"] = () => {};
  return {
    ...dom,
    teardown: () => {
      dom.teardown();
      if (prevLocation === undefined) delete g["location"];
      else g["location"] = prevLocation;
      if (prevHistory === undefined) delete g["history"];
      else g["history"] = prevHistory;
      if (prevAddEventListener === undefined) delete g["addEventListener"];
      else g["addEventListener"] = prevAddEventListener;
      if (prevRemoveEventListener === undefined) delete g["removeEventListener"];
      else g["removeEventListener"] = prevRemoveEventListener;
    },
  };
}

describe("FE-PR10 Model Registry & Governance Mounted React <StrictMode> Suite", () => {
  let activeDom: InstalledTestDom | null = null;
  let activeRoot: Root | null = null;
  let activeRuntime: FrontendRuntime | null = null;

  afterEach(async () => {
    await act(async () => {
      activeRoot?.unmount();
      activeRuntime?.dispose();
      await Promise.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });
    activeRoot = null;
    activeRuntime = null;
    vi.unstubAllGlobals();
    activeDom?.teardown();
    activeDom = null;
  });

  it("B5-V01/V03..V10/V52: discovers bindings with exact filters, pagination, family count, B4 handoff verification, and route guards", async () => {
    activeDom = installDomWithLocation();
    const seenUrls: string[] = [];

    activeRuntime = await createAuthedRuntime(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (url.includes("/api/v1/model_registry/bindings?")) {
        const parsed = new URL(url, ORIGIN);
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const name = parsed.searchParams.get("registered_name");
        const version = parsed.searchParams.get("model_version");
        if (name === "ebm-demo" && version === "v1") {
          return jsonRes({ items: [BINDING_1], limit: 25, offset, next_offset: null });
        }
        if (offset === 0) {
          const fullPage = [
            BINDING_1,
            ...Array.from({ length: 24 }, (_, idx) => ({
              binding_id: `bind-pad-${idx + 1}`,
              registered_name: "ebm-demo",
              model_version: `v${idx + 2}`,
              manifest_digest: D_MAN_1,
              binding_digest: D_BND_1,
            })),
          ];
          return jsonRes({ items: fullPage, limit: 25, offset: 0, next_offset: 25 });
        }
        return jsonRes({ items: [BINDING_2], limit: 25, offset: 25, next_offset: null });
      }
      if (url.endsWith("/api/v1/model_registry/models/ebm-demo")) {
        return jsonRes({ registered_name: "ebm-demo", version_count: 3 });
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1")) {
        return jsonRes({
          binding_id: BINDING_1.binding_id,
          registered_name: BINDING_1.registered_name,
          model_version: BINDING_1.model_version,
          manifest_digest: BINDING_1.manifest_digest,
        });
      }
      return jsonRes({});
    }, ["ml.model.read"]);

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/models">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["model-registry"])}
              >
                <ModelRegistryPage runtime={activeRuntime!} session={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    // Bounded pagination page 1 -> page 2
    await waitForCondition(
      () => findByTestId(activeDom!.container, "open-binding-bind-ebm-1") !== null,
      1500,
      () => `seenUrls=${JSON.stringify(seenUrls)} text=${activeDom!.container.textContent.slice(0, 400)}`,
    );
    expect(seenUrls.some((u) => u.includes("/api/v1/model_registry/bindings?limit=25&offset=0"))).toBe(true);

    // Exact registered_name + model_version filter + authoritative family count
    await act(async () => {
      changeField(findByTestId(activeDom!.container, "registry-filter-name")!, "ebm-demo");
      changeField(findByTestId(activeDom!.container, "registry-filter-version")!, "v1");
    });
    const filterForm = findByTestId(activeDom!.container, "registry-apply-filters")!.parentNode as TestElement;
    await act(async () => {
      submitForm(filterForm);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "family-version-count")?.textContent === "3");
    expect(seenUrls.some((u) => u.includes("registered_name=ebm-demo&model_version=v1"))).toBe(true);

    // B4 Handoff mismatch blocks selection (B5-V10)
    await act(async () => {
      changeField(
        findByTestId(activeDom!.container, "model-handoff-textarea")!,
        `kind=model_binding binding_id=bind-ebm-1 registered_name=ebm-demo model_version=v1 manifest_digest=${D_MAN_2}`,
      );
    });
    const handoffForm = findByTestId(activeDom!.container, "model-handoff-verify-button")!.parentNode!.parentNode as TestElement;
    await act(async () => {
      submitForm(handoffForm);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "model-handoff-mismatch") !== null);
    expect(findByTestId(activeDom!.container, "model-handoff-open-link")).toBeNull();

    // B4 Handoff exact match succeeds (B5-V08)
    await act(async () => {
      changeField(
        findByTestId(activeDom!.container, "model-handoff-textarea")!,
        `handoff_role=Model Registry\nkind=model_binding binding_id=bind-ebm-1 registered_name=ebm-demo model_version=v1 manifest_digest=${D_MAN_1}`,
      );
    });
    await act(async () => {
      submitForm(handoffForm);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "model-handoff-open-link") !== null);

    // Governance discovery unavailable for reader holding ml.model.read when model-registry is unadvertised
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <App
            runtime={activeRuntime!}
            initialPath="/studio/models"
            capabilitiesOverride={makeDualCapabilities([], ["prediction-discovery", "prediction"])}
          />
        </StrictMode>,
      );
    });
    await waitForCondition(() =>
      activeDom!.container.textContent.includes("Model Registry & Governance is unavailable"),
    );

    // Prediction-only principal (no ml.model.read) denied on /studio/models via App route guard (B5-V03)
    const predOnlyRuntime = await createAuthedRuntime(
      async () => jsonRes({}),
      ["ml.predict"],
      "user-pred-only",
    );
    try {
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <App
              key="pred-only"
              runtime={predOnlyRuntime}
              initialPath="/studio/models"
              capabilitiesOverride={makeDualCapabilities([], ["prediction-discovery", "prediction"])}
            />
          </StrictMode>,
        );
      });
      await waitForCondition(() => activeDom!.container.textContent.includes("Route Restricted"));
    } finally {
      predOnlyRuntime.dispose();
    }
  });

  it("B5-V11..V28: verifies binding_digest resolution, EBM & partial contracts, complete->incomplete lineage eviction, and evaluation dataset checks", async () => {
    activeDom = installDomWithLocation();
    let contractMode: "ebm" | "partial_mlp" | "mismatch" = "ebm";
    let lineageMode: "complete" | "partial_training" | "incomplete_empty" | "dataset_mismatch" = "complete";
    let includeSummary = false;

    activeRuntime = await createAuthedRuntime(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1")) {
        return jsonRes({
          binding_id: BINDING_1.binding_id,
          registered_name: BINDING_1.registered_name,
          model_version: BINDING_1.model_version,
          manifest_digest: BINDING_1.manifest_digest,
        });
      }
      if (url.endsWith("/api/v1/model_registry/models/ebm-demo")) {
        return jsonRes({ registered_name: "ebm-demo", version_count: 2 });
      }
      if (url.includes("/api/v1/model_registry/bindings?")) {
        return jsonRes({
          items: includeSummary ? [BINDING_1] : [],
          limit: 25,
          offset: 0,
          next_offset: null,
        });
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1/contract")) {
        if (contractMode === "ebm") return jsonRes(EBM_CONTRACT);
        if (contractMode === "partial_mlp") return jsonRes(MLP_PARTIAL_CONTRACT);
        return jsonRes({ ...EBM_CONTRACT, binding_id: "wrong-binding" });
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1/lineage")) {
        if (lineageMode === "complete") return jsonRes(COMPLETE_LINEAGE);
        if (lineageMode === "partial_training") {
          return jsonRes({ ...COMPLETE_LINEAGE, status: "incomplete", dataset: null });
        }
        if (lineageMode === "incomplete_empty") {
          return jsonRes({ ...COMPLETE_LINEAGE, status: "incomplete", training: null, dataset: null });
        }
        return jsonRes({
          ...COMPLETE_LINEAGE,
          dataset: { ...COMPLETE_LINEAGE.dataset!, content_digest: D_DS_BAD },
        });
      }
      if (url.includes("/api/v1/model_registry/bindings/bind-ebm-1/evaluation-results")) {
        return jsonRes({
          items: [EVAL_APPROVED, EVAL_REJECTED],
          limit: 25,
          offset: 0,
          next_offset: null,
        });
      }
      if (url.includes("/api/v1/model_registry/bindings/bind-ebm-1/approvals")) {
        return jsonRes({ items: [], limit: 25, offset: 0, next_offset: null });
      }
      return jsonRes({});
    }, ["ml.model.read", "ml.model.approve"]);

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    function Harness() {
      const approval = useModelApprovalMutation({
        runtime: activeRuntime!,
        session,
        canReadModel: true,
      });
      return (
        <ModelBindingDetail
          runtime={activeRuntime!}
          session={session}
          bindingId="bind-ebm-1"
          approval={approval}
        />
      );
    }

    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/models/bind-ebm-1">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["model-registry"])}
              >
                <Harness />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    // B5-V11: Missing summary row -> binding_digest unavailable (never substituted with manifest_digest), approval blocked
    await waitForCondition(
      () => findByTestId(activeDom!.container, "binding-digest-missing-notice") !== null,
    );
    expect(findByTestId(activeDom!.container, "binding-detail-binding-digest")).toBeNull();
    expect(findByTestId(activeDom!.container, "approval-review-button")!.disabled).toBe(true);

    // B5-V14: Complete EBM contract reuses B1 tensor summary + signal/pad order
    await waitForCondition(() => findByTestId(activeDom!.container, "tensor-expected-shape") !== null);
    expect(findByTestId(activeDom!.container, "tensor-expected-shape")!.textContent).toContain("[2, 3]");
    expect(findByTestId(activeDom!.container, "tensor-signal-order")!.textContent).toContain("sig_a, sig_b");

    // B5-V17 & B5-V20: Complete lineage shows training + dataset links and matches evaluation dataset_digest
    await waitForCondition(() => findByTestId(activeDom!.container, "lineage-open-training-job") !== null);
    expect(findByTestId(activeDom!.container, "lineage-open-dataset-version")).not.toBeNull();
    expect(
      findByTestId(activeDom!.container, "evaluation-dataset-cmp-eval-pass-1")!.textContent,
    ).toContain("Matches dataset lineage");
    // B5-V28: Missing null metric displayed as Unavailable, never 0
    expect(
      findByTestId(activeDom!.container, "evaluation-metrics-eval-pass-1")!.textContent,
    ).toContain("Unavailable");

    // B5-V15: Partial MLP contract (status=incomplete, valid contract + digest, usage=null) preserves technical metadata
    contractMode = "partial_mlp";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "model-contract-refresh")!);
    });
    await waitForCondition(
      () => findByTestId(activeDom!.container, "model-contract-partial-usage-notice") !== null,
    );
    expect(findByTestId(activeDom!.container, "model-contract-status")!.textContent).toBe("incomplete");
    expect(findByTestId(activeDom!.container, "model-contract-input-schema-version")!.textContent).toBe(
      "mlp-features-v1",
    );
    expect(findByTestId(activeDom!.container, "contract-usage-missing")).not.toBeNull();

    // B5-V16: Contract identity mismatch rejected
    contractMode = "mismatch";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "model-contract-refresh")!);
    });
    await waitForCondition(
      () => findByTestId(activeDom!.container, "model-contract-metadata") === null,
    );

    // B5-V18 & B5-V19: Complete -> incomplete lineage transition immediately removes old training/dataset links
    lineageMode = "partial_training";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "model-lineage-refresh")!);
    });
    await waitForCondition(
      () => findByTestId(activeDom!.container, "lineage-dataset-unavailable") !== null,
    );
    expect(findByTestId(activeDom!.container, "lineage-open-dataset-version")).toBeNull();
    expect(findByTestId(activeDom!.container, "lineage-open-training-job")).not.toBeNull();
    expect(
      findByTestId(activeDom!.container, "evaluation-dataset-cmp-eval-pass-1")!.textContent,
    ).toContain("unavailable");

    lineageMode = "incomplete_empty";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "model-lineage-refresh")!);
    });
    await waitForCondition(
      () => findByTestId(activeDom!.container, "lineage-training-unavailable") !== null,
    );
    expect(findByTestId(activeDom!.container, "lineage-open-training-job")).toBeNull();

    // B5-V12 & B5-V26: Establish binding_digest via summary refresh, then verify dataset mismatch blocks approval
    includeSummary = true;
    lineageMode = "dataset_mismatch";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "model-binding-refresh")!);
      activeDom!.clickElement(findByTestId(activeDom!.container, "model-lineage-refresh")!);
    });
    await waitForCondition(
      () => findByTestId(activeDom!.container, "binding-detail-binding-digest")?.textContent === D_BND_1,
    );
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "evaluation-dataset-cmp-eval-pass-1")?.textContent.includes(
          "MISMATCH",
        ) ?? false,
    );

    // Select passing evaluation + staging environment -> still blocked by dataset digest mismatch!
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "select-evaluation-eval-pass-1")!);
      activeDom!.setInputValue(findByTestId(activeDom!.container, "approval-environment-select")!, "staging");
    });
    expect(findByTestId(activeDom!.container, "approval-review-button")!.disabled).toBe(true);
    expect(
      findByTestId(activeDom!.container, "approval-precondition-blockers")!.textContent,
    ).toContain("does not match the authorized dataset lineage");

    // B5-V22: Selecting REJECTED_BY_POLICY evaluation keeps approval blocked even when lineage matches
    lineageMode = "complete";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "model-lineage-refresh")!);
      activeDom!.clickElement(findByTestId(activeDom!.container, "select-evaluation-eval-fail-2")!);
    });
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "approval-precondition-blockers")?.textContent.includes(
          "REJECTED_BY_POLICY",
        ) ?? false,
    );
    expect(findByTestId(activeDom!.container, "approval-review-button")!.disabled).toBe(true);
  });

  it("B5-F01, F03 and F04-R1: invalidates confirmation and handoff when authoritative reads change", async () => {
    activeDom = installDomWithLocation();
    let posts = 0;
    let lineage: ModelLineageResponse = COMPLETE_LINEAGE;
    let lineageReadFailed = false;
    let evaluation = EVAL_APPROVED;
    let evaluationStatus = 200;
    let historyStatus = 200;
    let historyApproval = EXISTING_APPROVAL_STAGING;
    let historyHasNextPage = false;
    let deniedEvaluationReads = 0;
    let invisibleHistoryReads = 0;
    activeRuntime = await createAuthedRuntime(async (input, init) => {
      const url = new URL(String(input), ORIGIN);
      const path = url.pathname;
      if (path.endsWith("/bindings/bind-ebm-1")) return jsonRes(BINDING_1);
      if (path.endsWith("/models/ebm-demo")) return jsonRes({ registered_name: "ebm-demo", version_count: 1 });
      if (path.endsWith("/bindings")) return jsonRes({ items: [BINDING_1], limit: 25, offset: 0, next_offset: null });
      if (path.endsWith("/contract")) return jsonRes(EBM_CONTRACT);
      if (path.endsWith("/lineage")) {
        return lineageReadFailed
          ? jsonRes({ code: "BAD_REQUEST", message: "Lineage refresh failed", request_id: "r-lineage", retryable: false }, 400)
          : jsonRes(lineage);
      }
      if (path.endsWith("/evaluation-results")) {
        if (evaluationStatus !== 200) {
          deniedEvaluationReads += 1;
          return jsonRes({ code: "FORBIDDEN", message: "Evaluation read revoked", request_id: "r-eval", retryable: false }, evaluationStatus);
        }
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return jsonRes({
          items: offset === 0 ? [evaluation] : [EVAL_REJECTED], limit: 25, offset,
          next_offset: offset === 0 ? 25 : null,
        });
      }
      if (path.endsWith("/approvals")) {
        if (init?.method === "POST") {
          posts += 1;
          return jsonRes({}, 500);
        }
        if (historyStatus !== 200) {
          invisibleHistoryReads += 1;
          return jsonRes({ code: "NOT_FOUND", message: "Approval history unavailable", request_id: "r-history", retryable: false }, historyStatus);
        }
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return jsonRes({
          items: offset === 0 ? [historyApproval] : [],
          limit: 25, offset, next_offset: offset === 0 && historyHasNextPage ? 25 : null,
        });
      }
      return jsonRes({});
    }, ["ml.model.read", "ml.model.approve"]);

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    function Harness({ authority }: { authority: typeof session }) {
      const approval = useModelApprovalMutation({ runtime: activeRuntime!, session: authority, canReadModel: true });
      return <ModelBindingDetail runtime={activeRuntime!} session={authority} bindingId={BINDING_1.binding_id} approval={approval} />;
    }
    activeRoot = createRoot(activeDom.container as unknown as Element);
    const render = async (authority = session) => {
      await act(async () => activeRoot!.render(
        <StrictMode><RouterProvider initialPath="/studio/models/bind-ebm-1">
          <QueryClientProvider client={queryClient}>
            <Harness authority={authority} />
          </QueryClientProvider>
        </RouterProvider></StrictMode>,
      ));
    };
    const element = (id: string) => findByTestId(activeDom!.container, id);
    const click = async (id: string) => {
      expect(element(id)).not.toBeNull();
      await act(async () => activeDom!.clickElement(element(id)!));
    };
    const handoff = () => element("model-deployment-handoff") !== null;
    const openReview = async () => {
      await waitForCondition(() => element("approval-review-button")?.disabled === false);
      await click("approval-review-button");
      expect(element("confirm-dialog-confirm")).not.toBeNull();
    };

    await render();
    await waitForCondition(() => element("select-evaluation-eval-pass-1") !== null);
    await click("select-evaluation-eval-pass-1");
    await act(async () => activeDom!.setInputValue(element("approval-environment-select")!, "staging"));
    await waitForCondition(() => element("select-approval-appr-existing-1") !== null);
    await click("select-approval-appr-existing-1");
    await waitForCondition(handoff);
    let finishCopy!: () => void;
    const writeText = vi.fn(() => new Promise<void>(resolve => { finishCopy = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await click("model-deployment-handoff-copy");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("approval_id=appr-existing-1"));
    await openReview();

    lineage = { ...COMPLETE_LINEAGE, dataset: { ...COMPLETE_LINEAGE.dataset!, content_digest: D_DS_BAD } };
    const reviewedConfirm = element("confirm-dialog-confirm")!;
    // Exercise the handler even before React paints the pending lineage read.
    await act(async () => {
      activeDom!.clickElement(element("model-lineage-refresh")!);
      activeDom!.clickElement(reviewedConfirm);
    });
    await waitForCondition(() => element("evaluation-dataset-cmp-eval-pass-1")?.textContent.includes("MISMATCH") === true);
    expect(element("confirm-dialog-confirm")).toBeNull();
    expect(posts).toBe(0);
    await waitForCondition(() => element("deployment-handoff-blocked")?.textContent.includes("conflicts with the authorized model lineage") === true);
    expect(handoff()).toBe(false);

    lineageReadFailed = true;
    await click("model-lineage-refresh");
    await waitForCondition(() => element("model-lineage-panel")?.textContent.includes("Read failed") === true);
    expect(handoff()).toBe(false);

    lineageReadFailed = false;
    lineage = { ...COMPLETE_LINEAGE, status: "incomplete", dataset: null };
    await click("model-lineage-refresh");
    await waitForCondition(() => element("model-lineage-incomplete-notice") !== null);
    expect(handoff()).toBe(false);
    expect(element("approval-review-button")?.disabled).toBe(true);
    expect(posts).toBe(0);
    lineage = COMPLETE_LINEAGE;
    await click("model-lineage-refresh");
    await waitForCondition(handoff);
    await act(async () => { finishCopy(); });
    expect(element("model-deployment-handoff-copy-status")?.textContent).toBe("");
    await openReview();
    evaluation = { ...EVAL_APPROVED, report_digest: D_REP_2 };
    await click("model-evaluations-refresh");
    await waitForCondition(() => element("selected-evaluation-summary")?.textContent.includes(D_REP_2) === true);
    expect(element("confirm-dialog-confirm")).toBeNull();
    expect(handoff()).toBe(false);
    expect(posts).toBe(0);

    evaluation = EVAL_APPROVED;
    await click("model-evaluations-refresh");
    await waitForCondition(handoff);
    await openReview();
    await render({ ...session, principal: { ...session.principal!, permissions: ["ml.model.read"] } });
    expect(element("confirm-dialog-confirm")).toBeNull();
    expect(element("approval-review-button")?.disabled).toBe(true);
    expect(posts).toBe(0);

    // Authorized pagination can retain previously observed evaluation evidence.
    function findPageButton(root: TestElement, label: string): TestElement | null {
      if (root.tagName === "BUTTON" && root.textContent === label) return root;
      for (const child of root.childNodes) {
        if (child instanceof TestElement) {
          const found = findPageButton(child, label);
          if (found) return found;
        }
      }
      return null;
    }
    const changePage = async (section: string, label: string) => {
      const button = findPageButton(element(section)!, label);
      expect(button).not.toBeNull();
      await act(async () => activeDom!.clickElement(button!));
    };
    await changePage("model-evaluations-panel", "Next page");
    await waitForCondition(() => element("select-evaluation-eval-fail-2") !== null);
    expect(handoff()).toBe(true);

    evaluationStatus = 403;
    await click("model-evaluations-refresh");
    await waitForCondition(() => deniedEvaluationReads > 0 && element("model-evaluations-table") === null);
    expect(handoff()).toBe(false);
    expect(element("selected-evaluation-summary")).toBeNull();
    expect(element("select-approval-appr-existing-1")).not.toBeNull();

    evaluationStatus = 200;
    await click("model-evaluations-refresh");
    await waitForCondition(() => element("select-evaluation-eval-fail-2") !== null);
    await click("select-approval-appr-existing-1");
    expect(handoff()).toBe(false);
    expect(element("deployment-handoff-blocked")).not.toBeNull();
    await click("select-approval-appr-existing-1");
    await changePage("model-evaluations-panel", "First page");
    await waitForCondition(() => element("select-evaluation-eval-pass-1") !== null);
    expect(handoff()).toBe(false);
    await click("select-approval-appr-existing-1");
    await waitForCondition(handoff);

    historyStatus = 404;
    await click("model-approvals-refresh");
    await waitForCondition(() => invisibleHistoryReads > 0 && element("model-approvals-table") === null);
    expect(handoff()).toBe(false);
    expect(element("deployment-handoff-section")).toBeNull();
    expect(element("select-evaluation-eval-pass-1")).not.toBeNull();

    historyStatus = 200;
    await click("model-approvals-refresh");
    await waitForCondition(() => element("select-approval-appr-existing-1") !== null);
    expect(handoff()).toBe(false);
    await click("select-approval-appr-existing-1");
    await waitForCondition(handoff);

    historyHasNextPage = true;
    historyApproval = { ...EXISTING_APPROVAL_STAGING, environment: "dev" };
    await click("model-approvals-refresh");
    await waitForCondition(() => element("model-approvals-table")?.textContent.includes("dev") === true);
    expect(handoff()).toBe(false);
    await changePage("model-approval-history-card", "Next page");
    await waitForCondition(() => element("model-approvals-table")?.textContent.includes("Offset 25") === true);
    expect(handoff()).toBe(false);

    historyApproval = EXISTING_APPROVAL_STAGING;
    await changePage("model-approval-history-card", "First page");
    await waitForCondition(() => element("select-approval-appr-existing-1") !== null);
    expect(handoff()).toBe(false);
    await click("select-approval-appr-existing-1");
    await waitForCondition(handoff);
    expect(posts).toBe(0);
  });

  it("B5-V02/V29..V35/V46..V50: enforces read-only gating, review invalidation, single non-idempotent POST (no Idempotency-Key), HTTP 201, scoped cache invalidation, and B6 handoff", async () => {
    activeDom = installDomWithLocation();
    const postCalls: Array<{ headers: Headers; body: unknown }> = [];
    let deploymentCalls = 0;
    let approvalsList: ModelApprovalRecord[] = [EXISTING_APPROVAL_STAGING];
    let releasePost: ((res: Response) => void) | null = null;

    activeRuntime = await createAuthedRuntime(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/deployments") && init?.method === "POST") {
        deploymentCalls += 1;
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1") && (!init?.method || init.method === "GET")) {
        return jsonRes({
          binding_id: BINDING_1.binding_id,
          registered_name: BINDING_1.registered_name,
          model_version: BINDING_1.model_version,
          manifest_digest: BINDING_1.manifest_digest,
        });
      }
      if (url.endsWith("/api/v1/model_registry/models/ebm-demo")) {
        return jsonRes({ registered_name: "ebm-demo", version_count: 1 });
      }
      if (url.includes("/api/v1/model_registry/bindings?")) {
        return jsonRes({ items: [BINDING_1], limit: 25, offset: 0, next_offset: null });
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1/contract")) {
        return jsonRes(EBM_CONTRACT);
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1/lineage")) {
        return jsonRes(COMPLETE_LINEAGE);
      }
      if (url.includes("/api/v1/model_registry/bindings/bind-ebm-1/evaluation-results")) {
        return jsonRes({ items: [EVAL_APPROVED], limit: 25, offset: 0, next_offset: null });
      }
      if (url.includes("/api/v1/model_registry/bindings/bind-ebm-1/approvals") && (!init?.method || init.method === "GET")) {
        return jsonRes({ items: approvalsList, limit: 25, offset: 0, next_offset: null });
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1/approvals") && init?.method === "POST") {
        postCalls.push({
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body ?? "{}")),
        });
        return await new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      return jsonRes({});
    }, ["ml.model.read", "ml.model.approve"]);

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    const unrelatedDatasetKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      session.principal!,
      "management",
      "datasets",
      [25, 0],
    );
    const unrelatedData = { items: [{ id: "ds-untouched" }] };
    let unrelatedFetches = 0;
    function UnrelatedCacheProbe(): null {
      useQuery({
        queryKey: unrelatedDatasetKey,
        queryFn: async () => {
          unrelatedFetches += 1;
          return unrelatedData;
        },
        staleTime: 60_000,
      });
      return null;
    }

    function Harness({ overrideSession }: { overrideSession: typeof session }) {
      const approval = useModelApprovalMutation({
        runtime: activeRuntime!,
        session: overrideSession,
        canReadModel: true,
      });
      return (
        <>
          <UnrelatedCacheProbe />
          <ModelBindingDetail
            runtime={activeRuntime!}
            session={overrideSession}
            bindingId="bind-ebm-1"
            approval={approval}
          />
        </>
      );
    }

    activeRoot = createRoot(activeDom.container as unknown as Element);

    // B5-V02: Read-only reader (no ml.model.approve) can inspect & build handoff, but cannot approve
    const readOnlySession = {
      ...session,
      principal: { ...session.principal!, permissions: ["ml.model.read"] },
    };
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/models/bind-ebm-1">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={readOnlySession}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["model-registry"])}
              >
                <Harness overrideSession={readOnlySession} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-readonly-notice") !== null);
    expect(findByTestId(activeDom!.container, "approval-review-button")!.disabled).toBe(true);
    // Existing approval can still produce verified B6 handoff
    await waitForCondition(
      () => findByTestId(activeDom!.container, "select-approval-appr-existing-1") !== null,
    );
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "select-approval-appr-existing-1")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "model-deployment-handoff") !== null);

    // Switch to authorized approver
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/models/bind-ebm-1">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["model-registry"])}
              >
                <Harness overrideSession={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    await waitForCondition(
      () => findByTestId(activeDom!.container, "select-evaluation-eval-pass-1") !== null,
    );
    // B5-V29: No default environment selected
    expect(findByTestId(activeDom!.container, "approval-environment-select")!.value).toBe("");
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "select-evaluation-eval-pass-1")!);
      activeDom!.setInputValue(findByTestId(activeDom!.container, "approval-environment-select")!, "staging");
    });
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-review-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);

    // B5-V30: Changing environment after opening confirmation invalidates the pending confirmation!
    await act(async () => {
      activeDom!.setInputValue(findByTestId(activeDom!.container, "approval-environment-select")!, "dev");
    });
    expect(findByTestId(activeDom!.container, "confirm-dialog-confirm")).toBeNull();

    // Open review again for dev, then double-click confirm -> ONLY ONE POST, NO Idempotency-Key (B5-V33, B5-V34)
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-review-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    const confirmBtn = findByTestId(activeDom!.container, "confirm-dialog-confirm")!;
    await act(async () => {
      activeDom!.clickElement(confirmBtn);
      activeDom!.clickElement(confirmBtn);
    });
    await waitForCondition(() => releasePost !== null);
    expect(postCalls.length).toBe(1);
    expect(postCalls[0]!.headers.get("Idempotency-Key")).toBeNull();
    expect(postCalls[0]!.body).toEqual({ evaluation_id: "eval-pass-1", environment: "dev" });

    // Resolve HTTP 201 and return updated approval history containing new approval (B5-V35, B5-V46, B5-V47, B5-V50)
    const newApprovalRecord: ModelApprovalRecord = {
      approval_id: "appr-dev-201",
      model_binding_id: "bind-ebm-1",
      evaluation_id: "eval-pass-1",
      report_digest: D_REP_1,
      binding_digest: D_BND_1,
      environment: "dev",
      created_at: 1_760_003_000,
    };
    approvalsList = [newApprovalRecord, EXISTING_APPROVAL_STAGING];
    const fetchesBefore = unrelatedFetches;
    await act(async () => {
      releasePost!(
        jsonRes(
          {
            approval_id: "appr-dev-201",
            tenant_id: "tenant-a",
            model_binding_id: "bind-ebm-1",
            evaluation_id: "eval-pass-1",
            report_digest: D_REP_1,
            binding_digest: D_BND_1,
            environment: "dev",
            approver_id: "user-gov-1",
          },
          201,
          "req-201-dev",
        ),
      );
    });

    await waitForCondition(() => findByTestId(activeDom!.container, "created-approval-id")?.textContent === "appr-dev-201");
    await waitForCondition(
      () => findByTestId(activeDom!.container, "select-approval-appr-dev-201") !== null,
    );
    expect(unrelatedFetches).toBe(fetchesBefore);
    expect(deploymentCalls).toBe(0);
    // Environment badges stay separate (dev and staging)
    expect(findByTestId(activeDom!.container, "model-approval-history-card")!.textContent).toContain("observed on page: dev");
    expect(findByTestId(activeDom!.container, "model-approval-history-card")!.textContent).toContain("observed on page: staging");

    const noticeText = () => findByTestId(activeDom!.container, "approval-created-notice")?.textContent;
    await waitForCondition(() => noticeText()?.includes("Verified in Approval History Readback") === true);
    const rereadHistory = async () => {
      await act(async () => {
        activeDom!.clickElement(findByTestId(activeDom!.container, "model-approvals-refresh")!);
      });
    };
    for (const difference of [
      { report_digest: D_REP_2 }, { evaluation_id: EVAL_REJECTED.evaluation_id }, { environment: "prod" as const },
    ]) {
      approvalsList = [{ ...newApprovalRecord, ...difference }];
      await rereadHistory();
      const changedField = Object.values(difference)[0]!;
      await waitForCondition(() =>
        noticeText()?.includes("Approval History Evidence Mismatch") === true &&
        findByTestId(activeDom!.container, "model-approvals-table")?.textContent.includes(changedField) === true,
      );
      expect(noticeText()).not.toContain("Verified in Approval History Readback");
      expect(noticeText()).toContain("HTTP 201 Created");
    }
    approvalsList = [EXISTING_APPROVAL_STAGING];
    await rereadHistory();
    await waitForCondition(() => noticeText()?.includes("History Readback Pending / Off Loaded Page") === true &&
      findByTestId(activeDom!.container, "select-approval-appr-existing-1") !== null);
    expect(noticeText()).toContain("HTTP 201 Created");
    approvalsList = [newApprovalRecord, EXISTING_APPROVAL_STAGING];
    await rereadHistory();
    await waitForCondition(() => noticeText()?.includes("Verified in Approval History Readback") === true);

  });

  it("B5-V36..V45 & V51: retains unresolved outcome on mismatched 201 / timeout, blocks competing approvals across navigation, reconciles history without false attribution, suppresses on 403, closes without POST, and clears on logout", async () => {
    activeDom = installDomWithLocation();
    let postCount = 0;
    let postMode: "bad_201" | "timeout" = "bad_201";
    let historyMode: "empty_page" | "candidates" | "forbidden_403" = "empty_page";

    activeRuntime = await createAuthedRuntime(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/model_registry/bindings/bind-ebm-1")) {
        return jsonRes({
          binding_id: BINDING_1.binding_id,
          registered_name: BINDING_1.registered_name,
          model_version: BINDING_1.model_version,
          manifest_digest: BINDING_1.manifest_digest,
        });
      }
      if (url.endsWith("/api/v1/model_registry/bindings/bind-mlp-2")) {
        return jsonRes({
          binding_id: BINDING_2.binding_id,
          registered_name: BINDING_2.registered_name,
          model_version: BINDING_2.model_version,
          manifest_digest: BINDING_2.manifest_digest,
        });
      }
      if (url.includes("/api/v1/model_registry/models/")) {
        return jsonRes({ registered_name: url.endsWith("ebm-demo") ? "ebm-demo" : "mlp-demo", version_count: 1 });
      }
      if (url.includes("/api/v1/model_registry/bindings?")) {
        return jsonRes({ items: [BINDING_1, BINDING_2], limit: 25, offset: 0, next_offset: null });
      }
      if (url.endsWith("/contract")) {
        const isFirst = url.includes("bind-ebm-1");
        return jsonRes(
          isFirst
            ? EBM_CONTRACT
            : { ...EBM_CONTRACT, binding_id: "bind-mlp-2", manifest_digest: D_MAN_2 },
        );
      }
      if (url.endsWith("/lineage")) {
        const isFirst = url.includes("bind-ebm-1");
        return jsonRes(
          isFirst
            ? COMPLETE_LINEAGE
            : { ...COMPLETE_LINEAGE, binding_id: "bind-mlp-2", manifest_digest: D_MAN_2 },
        );
      }
      if (url.includes("/evaluation-results")) {
        const isFirst = url.includes("bind-ebm-1");
        return jsonRes({
          items: [
            isFirst
              ? EVAL_APPROVED
              : {
                  ...EVAL_APPROVED,
                  evaluation_id: "eval-mlp-2",
                  model_binding_id: "bind-mlp-2",
                  manifest_digest: D_MAN_2,
                },
          ],
          limit: 25,
          offset: 0,
          next_offset: null,
        });
      }
      if (url.includes("/approvals") && (!init?.method || init.method === "GET")) {
        if (historyMode === "forbidden_403") {
          return jsonRes(
            { code: "FORBIDDEN", message: "Model read revoked", request_id: "r-403", retryable: false },
            403,
            "r-403",
          );
        }
        if (historyMode === "empty_page") {
          return jsonRes({ items: [], limit: 25, offset: 0, next_offset: 25 });
        }
        return jsonRes({
          items: [
            {
              approval_id: "appr-concurrent-new",
              model_binding_id: "bind-ebm-1",
              evaluation_id: "eval-pass-1",
              report_digest: D_REP_1,
              binding_digest: D_BND_1,
              environment: "staging",
              created_at: 1_760_004_000,
            },
            EXISTING_APPROVAL_STAGING,
          ],
          limit: 25,
          offset: 0,
          next_offset: null,
        });
      }
      if (url.endsWith("/approvals") && init?.method === "POST") {
        postCount += 1;
        if (postMode === "bad_201") {
          // B5-V36: HTTP 201 with mismatched approver_id -> MUST retain unresolved outcome!
          return jsonRes(
            {
              approval_id: "appr-mismatch-201",
              tenant_id: "tenant-a",
              model_binding_id: "bind-ebm-1",
              evaluation_id: "eval-pass-1",
              report_digest: D_REP_1,
              binding_digest: D_BND_1,
              environment: "staging",
              approver_id: "wrong-approver",
            },
            201,
            "req-bad-201",
          );
        }
        // B5-V37: Simulated network/timeout error -> no auto-replay
        throw new TypeError("Simulated transport failure after dispatch");
      }
      return jsonRes({});
    }, ["ml.model.read", "ml.model.approve"]);

    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    function ShellHarness({ activeBindingId }: { activeBindingId: string }) {
      const currentSession = activeRuntime!.sessionManager.getSnapshot();
      const approval = useModelApprovalMutation({
        runtime: activeRuntime!,
        session: currentSession,
        canReadModel: true,
      });
      return (
        <>
          <ModelApprovalStatusBanner
            approval={approval}
            activePathname={`/studio/models/${activeBindingId}`}
          />
          <ModelBindingDetail
            runtime={activeRuntime!}
            session={currentSession}
            bindingId={activeBindingId}
            approval={approval}
          />
        </>
      );
    }

    const renderBinding = async (bindingId: string) => {
      const currentSession = activeRuntime!.sessionManager.getSnapshot();
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <RouterProvider initialPath={`/studio/models/${bindingId}`}>
              <QueryClientProvider client={queryClient}>
                <CapabilitiesProvider
                  runtime={activeRuntime!}
                  session={currentSession}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCapabilities(["model-registry"])}
                >
                  <ShellHarness activeBindingId={bindingId} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });
    };

    // 1. Trigger mismatched HTTP 201 on bind-ebm-1 -> unresolved outcome retained (B5-V36)
    await renderBinding("bind-ebm-1");
    await waitForCondition(
      () => findByTestId(activeDom!.container, "select-evaluation-eval-pass-1") !== null,
    );
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "select-evaluation-eval-pass-1")!);
      activeDom!.setInputValue(findByTestId(activeDom!.container, "approval-environment-select")!, "staging");
    });
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-review-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    });

    await waitForCondition(() => findByTestId(activeDom!.container, "approval-unresolved-banner") !== null);
    expect(postCount).toBe(1);
    // B5-V42: First page has no match -> does NOT claim definitive failure
    await waitForCondition(
      () => findByTestId(activeDom!.container, "approval-recovery-no-match-on-page") !== null,
    );
    expect(
      findByTestId(activeDom!.container, "approval-recovery-no-match-on-page")!.textContent,
    ).toContain("does NOT establish that the original approval request failed");

    // 2. Navigate to competing binding bind-mlp-2 -> original unresolved intent preserved AND bind-mlp-2 approval blocked (B5-V38, B5-V39)
    await renderBinding("bind-mlp-2");
    await waitForCondition(() => findByTestId(activeDom!.container, "select-evaluation-eval-mlp-2") !== null);
    expect(findByTestId(activeDom!.container, "approval-unresolved-banner")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "approval-recovery-open-binding-link")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "approval-review-button")!.disabled).toBe(true);

    // 3. Return to bind-ebm-1 and check 403 suppression (B5-V43)
    historyMode = "forbidden_403";
    await renderBinding("bind-ebm-1");
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-recovery-panel") !== null);
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-recovery-refresh-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-recovery-table") === null);
    expect(findByTestId(activeDom!.container, "approval-recovery-close-button")!.disabled).toBe(true);

    // 4. Restore authorized history with concurrent matching candidates (B5-V40, B5-V41)
    historyMode = "candidates";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-recovery-refresh-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-recovery-table") !== null);
    const recoveryText = findByTestId(activeDom!.container, "approval-recovery-panel")!.textContent;
    expect(recoveryText).toContain("New candidate match (attribution unverified)");
    expect(recoveryText).toContain("does not return approver_id");

    // B5-F02: Refresh while closure is open. A forbidden read keeps the same intent unresolved.
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-recovery-close-button")!);
    });
    const staleClose = findByTestId(activeDom!.container, "confirm-dialog-confirm")!;
    expect(staleClose).not.toBeNull();
    historyMode = "forbidden_403";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-recovery-refresh-button")!);
      activeDom!.clickElement(staleClose);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-recovery-panel")?.textContent.includes("Access restricted") === true);
    expect(findByTestId(activeDom!.container, "confirm-dialog-confirm")).toBeNull();
    expect(findByTestId(activeDom!.container, "approval-unresolved-banner")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "approval-review-button")!.disabled).toBe(true);
    expect(postCount).toBe(1);

    historyMode = "candidates";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-recovery-refresh-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-recovery-table") !== null);
    expect(findByTestId(activeDom!.container, "confirm-dialog-confirm")).toBeNull();

    // 5. Explicit reviewed closure sends NO new POST (B5-V44)
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-recovery-close-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-unresolved-banner") === null);
    expect(postCount).toBe(1);

    // 6. Subsequent new approval requires separate confirmation; transport failure triggers no auto-replay (B5-V37, B5-V45)
    postMode = "timeout";
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "select-evaluation-eval-pass-1")!);
      activeDom!.setInputValue(findByTestId(activeDom!.container, "approval-environment-select")!, "staging");
    });
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "approval-review-button")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await act(async () => {
      activeDom!.clickElement(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approval-unresolved-banner") !== null);
    expect(postCount).toBe(2); // Zero automatic replay!

    // 7. Logout clears in-memory approval recovery state (B5-V51)
    await act(async () => {
      await activeRuntime!.sessionManager.logout();
    });
    await renderBinding("bind-ebm-1");
    expect(findByTestId(activeDom!.container, "approval-unresolved-banner")).toBeNull();
  });
});
