import { act, StrictMode } from "react";
import { expect, it, vi } from "vitest";
import type { DeploymentDetail, DeploymentRecord, ManagementEndpoint } from "../src/api/management/client";
import { DEFAULT_TIMEOUT_MS } from "../src/api/transport/httpClient";
import { App } from "../src/app/App";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { deploymentStates, gatewayMatches, parseDeploymentHandoff, routeMatch, validDeploymentDetail, validDeploymentPage, validManagementEndpoint } from "../src/features/deployments/deploymentDomain";
import { DEFAULT_OBSERVATION_BUDGET_MS } from "../src/shared/observation/jobObservation";
import { validateReturnTo } from "../src/shared/auth/returnTo";
import { formatCopyableResourceRef } from "../src/shared/workflow/contextHandoff";
import { installReactStrictModeDom, TestElement, TestEvent, type TestNode } from "./helpers/reactStrictModeDom";
import { makeSyntheticEbmEndpointDetail } from "./portalFixtures";

const origin = "http://127.0.0.1:8080";
const workspace = "/studio/deployments";
const api = "/mgmt/api/v1/deployments";
const registry = "/mgmt/api/v1/model_registry/bindings";
const endpoint = "synthetic-ebm";
const permissions = ["ml:deploy", "ml:model:read", "ml:predict"];
const capabilities = ["deployment-read", "deployment-submit", "model-registry"];
const manifest = "a".repeat(64);
const binding = { binding_id: "binding-one", registered_name: "ebm-synthetic", model_version: "1",
  manifest_digest: manifest, binding_digest: "b".repeat(64) };
const evaluation = {
  model_binding_id: binding.binding_id, evaluation_id: "eval-one", manifest_digest: manifest, dataset_digest: "d".repeat(64),
  report_digest: "c".repeat(64), policy_version: "policy-v1", evaluator_version: "eval-v1", decision: "APPROVED_BY_POLICY",
  metrics: { samples: 20, accuracy: 0.8 }, created_at: 1760000000,
};
const approval = { approval_id: "approval-one", model_binding_id: binding.binding_id, environment: "staging" as const,
  binding_digest: binding.binding_digest, evaluation_id: evaluation.evaluation_id, report_digest: evaluation.report_digest, created_at: 1760000010 };
const handoff = [
  formatCopyableResourceRef({ kind: "model_binding", ...binding }),
  formatCopyableResourceRef({ kind: "evaluation_result", evaluation_id: evaluation.evaluation_id, model_binding_id: binding.binding_id, report_digest: evaluation.report_digest }),
  formatCopyableResourceRef({ kind: "approval_record", approval_id: approval.approval_id, model_binding_id: binding.binding_id, environment: approval.environment }),
].join("\n");
const lineage = { binding_id: binding.binding_id, manifest_digest: manifest, run_id: "run-one", status: "incomplete", training: null, dataset: null };
const completeLineage = {
  ...lineage, status: "complete",
  training: { job_id: "job-one", attempt_id: "attempt-one", attempt_number: 1, spec_digest: manifest,
    recipe_id: "recipe", recipe_version: "1" },
  dataset: { id: "synthetic", version: "1", content_digest: evaluation.dataset_digest },
};
const detail: DeploymentDetail = {
  deployment_id: "deployment-one", endpoint_id: endpoint, generation: 1, state: "ACTIVE", desired_state: "ACTIVE",
  observed_state: "ACTIVE", model_binding_id: binding.binding_id, approval_id: approval.approval_id,
};
const historical: DeploymentDetail = { ...detail, deployment_id: "deployment-old", generation: 1, state: "RETIRED", observed_state: "RETIRED" };
const current: DeploymentDetail = { ...detail, generation: 2 };
const route: ManagementEndpoint = {
  endpoint_id: endpoint, deployment_id: current.deployment_id, route_revision: 4, generation: current.generation,
  readiness: "unknown", route_state: "active", model_binding_id: binding.binding_id, approval_id: approval.approval_id,
  registered_name: binding.registered_name, model_version: binding.model_version, manifest_digest: manifest, environment: approval.environment,
};
const unassigned: ManagementEndpoint = {
  ...route, route_state: "unassigned", deployment_id: null, generation: null, model_binding_id: null, approval_id: null,
  registered_name: null, model_version: null, manifest_digest: null, environment: null,
};
const row = (generation: DeploymentDetail, routeRevision = 4): DeploymentRecord => ({
  deployment_id: generation.deployment_id, endpoint_id: generation.endpoint_id, generation: generation.generation,
  model_binding_id: generation.model_binding_id, approval_id: generation.approval_id,
  state: generation.state as DeploymentRecord["state"], route_revision: routeRevision, expected_route_revision: 0,
  resources_released: generation.state === "RETIRED", routed: generation.state === "ACTIVE",
  spec_digest: "e".repeat(64), registered_name: binding.registered_name, model_version: binding.model_version,
  manifest_digest: manifest, environment: approval.environment,
});
const page = (items: readonly unknown[], offset = 0, next_offset: number | null = null) => ({ items, offset, limit: 25, next_offset });
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json", "X-Request-ID": "req-fixture" },
});
const unavailable = (status = 404) => json({ detail: "Synthetic fixture response." }, status);
const gatewayDetail = makeSyntheticEbmEndpointDetail({
  deployment_id: current.deployment_id, generation: current.generation, route_revision: route.route_revision,
  model_binding_id: binding.binding_id, registered_model: binding.registered_name, model_version: binding.model_version,
});

function find(node: TestNode, predicate: (element: TestElement) => boolean): TestElement | undefined {
  if (node instanceof TestElement && predicate(node)) return node;
  for (const child of node.childNodes) {
    const matched = find(child, predicate);
    if (matched) return matched;
  }
}

async function mount(path: string, read: (url: URL, options?: RequestInit) => Response | Promise<Response>, access = {
  grants: permissions, management: capabilities, gateway: true,
}) {
  const dom = installReactStrictModeDom();
  vi.stubGlobal("location", new URL(path, origin));
  const runtime = createFrontendRuntime({ origin, fetchImpl: async (input, options) => {
    const url = new URL(String(input), origin);
    if (url.pathname.endsWith("/identity/login")) return json({ access_token: "synthetic-fixture", token_type: "bearer", expires_in: 3600 });
    if (url.pathname.endsWith("/identity/me")) return json({ tenant_id: "fixture", user_id: "operator", username: "fixture", permissions: access.grants });
    if (url.pathname.endsWith("/identity/logout")) return new Response(null, { status: 204 });
    return read(url, options);
  } });
  await runtime.sessionManager.login({ tenant_id: "fixture", username: "fixture", password: "synthetic" }, { requireDiscoveredIdentity: false });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container as unknown as HTMLElement);
  const discovery = (ids: string[]) => ({
    status: "available" as const, requestId: null, items: ids.map(id => ({
      id, method: "GET" as const, url: api, description: id, known: true, exposedInProxy: true,
    })),
  });
  const setCapabilities = (ids: string[]) => act(async () => root.render(<StrictMode><App runtime={runtime} initialPath={path} capabilitiesOverride={{
    management: discovery(ids), prediction: discovery(access.gateway ? ["prediction-discovery", "prediction"] : []),
  }} /></StrictMode>));
  await setCapabilities(access.management);
  const until = (assert: () => void) => vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)); });
    assert();
  });
  const byId = (id: string) => find(dom.container, element => element.getAttribute("data-testid") === id);
  const control = (label: string, tag = "BUTTON") => find(dom.container, element => element.tagName === tag && element.textContent.trim() === label);
  const click = async (element: TestElement | undefined, count = 1) => {
    expect(element).toBeDefined();
    await act(async () => {
      for (let i = 0; i < count; i++) {
        element!.dispatchEvent(Object.assign(new TestEvent("click", { bubbles: true }), { button: 0 }));
      }
    });
  };
  return { ...dom, runtime, until, byId, control, click, setCapabilities, close: async () => {
    await act(async () => {
      root.unmount();
      runtime.dispose();
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    vi.unstubAllGlobals();
    dom.teardown();
  } };
}

function submitForm(form: TestElement) {
  // The lightweight test DOM has no native form submission default action.
  const reactKey = Object.keys(form).find(key => key.startsWith("__reactProps$"))!;
  const reactProps = (form as unknown as Record<string, { onSubmit(event: { currentTarget: TestElement; preventDefault(): void }): void }>)[reactKey]!;
  reactProps.onSubmit({ currentTarget: form, preventDefault() {} });
}

function governanceRead(path: string) {
  if (path === registry) return json(page([binding]));
  if (path === `${registry}/${binding.binding_id}`) {
    const { binding_digest, ...bindingDetail } = binding;
    return json({ ...bindingDetail, run_id: "run-one", artifact_profile: "mlflow" });
  }
  if (path.endsWith("/lineage")) return json(lineage);
  if (path.endsWith("/evaluation-results")) return json(page([evaluation]));
  if (path.endsWith("/approvals")) return json(page([approval]));
}

async function configureRollout(ui: Awaited<ReturnType<typeof mount>>, blocked = false) {
  await ui.until(() => expect(ui.control("Read governance evidence")).toBeDefined());
  await act(async () => ui.setInputValue(find(ui.container, el => el.tagName === "TEXTAREA")!, handoff));
  await ui.click(ui.control("Read governance evidence"));
  await ui.until(() => expect(ui.byId("rollout-governance-verified")).toBeDefined());
  await ui.click(ui.byId("rollout-to-endpoint"));
  const form = ui.byId("rollout-endpoint-form")!;
  const input = find(form, el => el.tagName === "INPUT")!;
  const inputKey = Object.keys(input).find(key => key.startsWith("__reactProps$"))!;
  const inputProps = (input as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[inputKey]!;
  await act(async () => inputProps.onChange({ target: { value: endpoint } }));
  await act(async () => submitForm(form));
  await ui.until(() => expect(ui.byId("rollout-to-review")?.disabled, ui.byId("deployment-action-review")?.textContent).toBe(blocked));
  if (!blocked) await ui.click(ui.byId("rollout-to-review"));
}

it("B6-V09/V13/V17/V22–V25: reads the exact B5 bundle, reviews a new endpoint and verifies one HTTP 202", async () => {
  const writes: RequestInit[] = [];
  const accepted = { deployment_id: "deployment-new", generation: 1, state: "REQUESTED" };
  const ui = await mount(`${workspace}/new`, (url, options) => {
    if (url.pathname === api && options?.method === "POST") { writes.push(options); return json(accepted, 202); }
    if (url.pathname === `${api}/deployment-new`) return json({ ...detail, ...accepted, observed_state: "REQUESTED" });
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await configureRollout(ui);
    await ui.click(ui.control("Review rollout"));
    const oldConfirmation = ui.byId("confirm-dialog-confirm")!;
    await act(async () => {
      ui.clickElement(ui.control("Back to endpoint")!);
      ui.clickElement(oldConfirmation);
    });
    expect(writes).toHaveLength(0);
    await ui.click(ui.byId("rollout-to-review"));
    await ui.click(ui.control("Review rollout"));
    await ui.click(ui.byId("confirm-dialog-confirm"), 2);
    await ui.until(() => expect(ui.byId("deployment-admitted")?.textContent).toContain("Exact identity readback matched"));
    expect(writes).toHaveLength(1);
    expect(new Headers(writes[0]!.headers).has("Idempotency-Key")).toBe(false);
    expect(JSON.parse(String(writes[0]!.body))).toEqual({ endpoint_id: endpoint, model_binding_id: binding.binding_id, approval_id: approval.approval_id });
  } finally { await ui.close(); }
});

it("B6-V14/V19/V20: evidence refresh fences open review before final confirmation", async () => {
  let forbidden = false;
  let revision = route.route_revision;
  let routeReads = 0;
  let historyReads = 0;
  let posts = 0;
  const ui = await mount(`${workspace}/new`, (url, options) => {
    if (options?.method === "POST") posts++;
    if (url.pathname.endsWith("/lineage") && forbidden) return unavailable(403);
    if (url.pathname === `${api}/endpoints/${endpoint}`) { routeReads++; return json({ ...route, route_revision: revision }); }
    if (url.pathname.endsWith("/history")) { historyReads++; return json(page([row(current, revision)])); }
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await configureRollout(ui);
    await ui.click(ui.control("Review rollout"));
    const beforeRefresh = [routeReads, historyReads];
    revision++;
    const staleRouteConfirm = ui.byId("confirm-dialog-confirm")!;
    await act(async () => {
      ui.clickElement(ui.control("Refresh endpoint and history")!);
      ui.clickElement(staleRouteConfirm);
    });
    await ui.until(() => expect(ui.control("Review rollout")?.disabled, ui.byId("deployment-action-review")?.textContent).toBe(false));
    expect(ui.byId("deployment-route-assignment")?.textContent).toContain(`revision ${revision}`);
    expect([routeReads - beforeRefresh[0]!, historyReads - beforeRefresh[1]!]).toEqual([1, 1]);
    expect(posts).toBe(0);
    await ui.click(ui.control("Review rollout"));
    forbidden = true;
    const staleGovernanceConfirm = ui.byId("confirm-dialog-confirm")!;
    await act(async () => {
      ui.clickElement(ui.control("Refresh governance evidence")!);
      ui.clickElement(staleGovernanceConfirm);
    });
    await ui.until(() => expect(ui.control("Review rollout")?.disabled).toBe(true));
    expect(posts).toBe(0);
  } finally { await ui.close(); }
});

it.each(["invalid_ack", "readback_failed", "mismatched_readback"] as const)(
  "B6-V26/V27/V30–V37: retains %s across SPA navigation, fences reviewed recovery and never replays",
  async failure => {
    let status = 404;
    let historyStatus = 200;
    const posts: string[] = [];
    const ui = await mount(`${workspace}/deployment-old`, (url, options) => {
      if (options?.method === "POST") {
        posts.push(url.pathname);
        return json({ deployment_id: failure === "invalid_ack" ? historical.deployment_id : "deployment-new", generation: 3, state: "REQUESTED" }, 202);
      }
      if (url.pathname === `${api}/deployment-old`) return json(historical);
      if (url.pathname === `${api}/deployment-new`) return failure === "mismatched_readback"
        ? json({ ...detail, deployment_id: "deployment-new", generation: 3, approval_id: "other-approval" }) : unavailable(status);
      if (url.pathname === `${api}/endpoints/${endpoint}`) return json(route);
      if (url.pathname.endsWith("/history")) {
        if (historyStatus !== 200) return unavailable(historyStatus);
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const equivalent = row({ ...current, deployment_id: "concurrent-candidate", generation: 4,
          state: "REQUESTED", observed_state: "REQUESTED" });
        const head = posts.length ? [equivalent, row(current)] : [row(current)];
        return json(offset ? page([row(historical)], 25) : page(head, 0, 25));
      }
      return governanceRead(url.pathname) ?? unavailable();
    });
    try {
      await ui.until(() => expect(ui.control("Use this generation as rollback target")).toBeDefined());
      // Rollback can be reviewed without a registry request.
      await ui.click(ui.control("Use this generation as rollback target"));
      await ui.until(() => expect(ui.control("Next page")?.disabled).toBe(false));
      expect(ui.control("Review rollback")?.disabled).toBe(true);
      await ui.click(ui.control("Next page"));
      await ui.until(() => expect(ui.control("Review rollback")?.disabled).toBe(false));
      await ui.click(ui.control("Review rollback"));
      await ui.click(ui.byId("confirm-dialog-confirm"));
      await ui.until(() => expect(ui.byId("deployment-recovery-notice")).toBeDefined());
      expect(ui.byId("deployment-recovery-notice")?.textContent).toContain(
        failure === "invalid_ack" ? "admission is unresolved" : "HTTP 202 returned a generation");
      expect(ui.control("Close rollback review")?.disabled).toBe(true);
      await ui.click(ui.control("Review endpoint history", "A"));
      await ui.until(() => expect(ui.control("Review local recovery closure")).toBeDefined());
      expect(ui.byId("deployment-recovery")?.textContent).toContain("An empty or nonmatching page leaves the original outcome unknown");
      expect(ui.byId("deployment-recovery")?.textContent).toContain("concurrent-candidate");
      expect(ui.byId("deployment-recovery")?.textContent).toContain("Matching candidate · attribution unverified");
      expect(!!ui.byId("deployment-admitted")).toBe(false);
      await ui.click(ui.control("Review local recovery closure"));
      const staleConfirm = ui.byId("confirm-dialog-confirm")!;
      historyStatus = 403;
      await act(async () => {
        ui.clickElement(ui.control("Refresh recovery history")!);
        ui.clickElement(staleConfirm);
      });
      await ui.until(() => expect(!!ui.control("Review local recovery closure"), ui.byId("deployment-recovery")?.textContent).toBe(false));
      expect(ui.byId("deployment-recovery-notice")).toBeDefined();
      historyStatus = 200;
      status = 403;
      await ui.click(ui.control("Refresh recovery history"));
      await ui.until(() => expect(ui.control("Review local recovery closure")).toBeDefined());
      if (failure === "invalid_ack") {
        await ui.click(ui.control("Review local recovery closure"));
        const priorPageConfirm = ui.byId("confirm-dialog-confirm")!;
        await act(async () => {
          ui.clickElement(find(ui.byId("deployment-recovery")!, el => el.tagName === "BUTTON" && el.textContent === "Next page")!);
          ui.clickElement(priorPageConfirm);
        });
        await ui.until(() => expect(ui.byId("deployment-recovery")?.textContent).toContain("Offset 25"));
        expect(!!ui.byId("confirm-dialog-confirm")).toBe(false);
      }
      await ui.click(ui.control("Review local recovery closure"));
      await ui.click(ui.byId("confirm-dialog-confirm"));
      await ui.until(() => expect(!!ui.byId("deployment-recovery"), ui.byId("deployment-recovery")?.textContent).toBe(false));
      expect(posts).toEqual([`${api}/deployment-old/rollback`]);
    } finally { await ui.close(); }
  },
);

it("B6-V38/V40/V42–V45/V51–V55: verifies independent SQL and Gateway route evidence and hides superseded handoffs", async () => {
  let revision = 4;
  let assigned = true;
  let mismatchedGateway = true;
  let posts = 0;
  const ui = await mount(`${workspace}/${current.deployment_id}`, (url, options) => {
    if (options?.method === "POST") posts++;
    if (url.pathname === `${api}/${current.deployment_id}`) return json(current);
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json({ ...route, route_revision: revision, ...(assigned ? {} : { deployment_id: "deployment-newer", generation: 3 }) });
    if (url.pathname.endsWith("/history")) return json(page(assigned ? [row(current, revision)] : [row({ ...current, generation: 3, deployment_id: "deployment-newer" }, revision)]));
    if (url.pathname.endsWith("/events")) return json(page([{ event_id: "audit-one", deployment_id: current.deployment_id, action: "deployment.create", created_at: 1760000000 }]));
    if (url.pathname === `/gateway/api/v1/prediction/endpoints/${endpoint}`) return json({ ...gatewayDetail, route_revision: mismatchedGateway ? revision - 1 : revision });
    return unavailable();
  });
  try {
    await ui.until(() => expect(ui.byId("deployment-gateway-verification")?.textContent).toContain("observations disagree"));
    expect(ui.container.textContent).toContain("deployment.create");
    expect(ui.byId("deployment-portal-handoff")).toBeUndefined();
    mismatchedGateway = false;
    await ui.click(ui.control("Refresh Gateway discovery"));
    await ui.until(() => expect(ui.byId("deployment-portal-handoff")).toBeDefined());
    expect(ui.byId("deployment-gateway-verification")?.textContent).toContain("runtime readiness unknown");
    let finishCopy!: () => void;
    const writeText = vi.fn(() => new Promise<void>(resolve => { finishCopy = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await ui.click(ui.byId("deployment-portal-handoff-copy"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`generation=${current.generation}`));
    revision++;
    await ui.click(ui.control("Refresh SQL route evidence"));
    await ui.until(() => expect(ui.byId("deployment-portal-handoff")).toBeDefined());
    await act(async () => { finishCopy(); });
    expect(ui.byId("deployment-portal-handoff-copy-status")?.textContent).toBe("");
    assigned = false;
    revision++;
    await ui.click(ui.control("Refresh SQL route evidence"));
    await ui.until(() => expect(ui.byId("deployment-route-verification")?.textContent).toContain("Another generation"));
    expect(ui.byId("deployment-portal-handoff")).toBeUndefined();
    expect(posts).toBe(0);
  } finally { await ui.close(); }
});

it("refreshes a settled generation once without restarting observation", async () => {
  let detailReads = 0;
  let posts = 0;
  const ui = await mount(`${workspace}/${current.deployment_id}`, (url, options) => {
    if (options?.method === "POST") posts++;
    if (url.pathname === `${api}/${current.deployment_id}`) { detailReads++; return json(current); }
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json(route);
    if (url.pathname.endsWith("/history")) return json(page([row(current)]));
    return unavailable();
  }, { grants: ["ml:deployment:read"], management: ["deployment-read"], gateway: false });
  try {
    await ui.until(() => expect(ui.control("Start observing")?.disabled).toBe(false));
    const initial = detailReads;
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.control("Resume observation")).toBeDefined());
    expect(detailReads - initial).toBe(1);
    await ui.click(ui.control("Refresh status once"));
    await ui.until(() => expect(ui.byId("deployment-state")?.textContent).toBe("ACTIVE"));
    expect(detailReads - initial).toBe(2);
    expect(ui.control("Resume observation")).toBeDefined();
    expect(ui.control("Stop observing")).toBeUndefined();
    expect(posts).toBe(0);
  } finally { await ui.close(); }
});

it("fences a stopped generation refresh when deployment authority is revoked", async () => {
  let statusReads = 0;
  let routeReads = 0;
  let writes = 0;
  let hold = false;
  let late: ((response: Response) => void) | undefined;
  let readSignal: AbortSignal | null | undefined;
  const ui = await mount(`${workspace}/${current.deployment_id}`, (url, options) => {
    if (options?.method === "POST") writes++;
    if (url.pathname === `${api}/${current.deployment_id}`) {
      statusReads++;
      if (hold) {
        readSignal = options?.signal;
        return new Promise<Response>(resolve => { late = resolve; });
      }
      return json({ ...current, state: "WARMING", observed_state: "WARMING" });
    }
    if (url.pathname === `${api}/endpoints/${endpoint}`) { routeReads++; return json(route); }
    return unavailable();
  });
  try {
    await ui.until(() => expect(ui.control("Start observing")?.disabled).toBe(false));
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.byId("deployment-state")?.textContent).toBe("WARMING"));
    await ui.click(ui.control("Stop observing"));
    const beforeRefresh = statusReads;
    hold = true;
    await ui.click(ui.control("Refresh status once"));
    await ui.until(() => expect(late).toBeDefined());
    const beforeRevocation = routeReads;
    expect(statusReads - beforeRefresh).toBe(1);
    await ui.setCapabilities(["model-registry"]);
    await ui.until(() => expect(readSignal?.aborted).toBe(true));
    await act(async () => late!(json(current)));
    expect(routeReads).toBe(beforeRevocation);
    expect(ui.byId("deployment-state")).toBeUndefined();
    expect(ui.byId("deployment-portal-handoff")).toBeUndefined();
    expect(ui.control("Use this generation as rollback target")).toBeUndefined();
    hold = false;
    await ui.setCapabilities(capabilities);
    await ui.until(() => expect(ui.control("Start observing")?.disabled).toBe(false));
    expect(statusReads).toBeGreaterThan(beforeRefresh + 1);
    expect(ui.control("Stop observing")).toBeUndefined();
    expect(writes).toBe(0);
  } finally { await ui.close(); }
});

it("B6-V01–V04/V51: readers without registry or Gateway access can inspect generations; prediction-only cannot", async () => {
  const paths: string[] = [];
  for (const access of [
    { grants: ["ml:deployment:read"], management: ["deployment-read"], gateway: false },
    { grants: ["ml:deploy"], management: ["deployment-submit"], gateway: false },
    { grants: ["ml:predict"], management: [], gateway: true },
  ]) {
    const before = paths.filter(path => path === api).length;
    const ui = await mount(workspace, url => {
      paths.push(url.pathname);
      return url.pathname === api ? json(page([row(current), row(historical)])) : unavailable();
    }, access);
    try {
      if (access.management.length) await ui.until(() => expect(ui.container.textContent).toContain("deployment-old"));
      else {
        expect(ui.container.textContent).not.toContain("deployment-old");
        expect(paths.filter(path => path === api)).toHaveLength(before);
      }
    } finally { await ui.close(); }
  }
  expect(paths.some(path => path.startsWith(registry) || path.startsWith("/gateway/api/v1/prediction/"))).toBe(false);
});

it("B6-V06/V07/V08/V10/V16/V38/V40/V42/V43/V52/V58: validates immutable generations, absent routes and advisory URLs", () => {
  expect(parseDeploymentHandoff(handoff)?.binding.binding_digest).toBe(binding.binding_digest);
  expect(parseDeploymentHandoff(handoff.replace("approval_id=approval-one", "approval_id=bad/id"))).toBeNull();
  expect(parseDeploymentHandoff(handoff.replace("evaluation_id=eval-one model_binding_id=binding-one", "evaluation_id=eval-one model_binding_id=binding-two"))).toBeNull();
  expect(validDeploymentPage([row(current), row(historical)])).toBe(true);
  expect(validDeploymentPage([row(historical), row(current)])).toBe(false);
  expect(validDeploymentPage([row(current), row(current)])).toBe(false);
  const emptyRoute = { ...route, approval_id: null, deployment_id: null, generation: null, model_binding_id: null,
    registered_name: null, model_version: null, manifest_digest: null, environment: null };
  for (const route_state of ["unassigned", "inconsistent"] as const) {
    expect(validManagementEndpoint({ ...emptyRoute, route_state })).toBe(true);
    expect(validManagementEndpoint({ ...route, route_state })).toBe(false);
    expect(routeMatch(current, { ...emptyRoute, route_state })).not.toBe("matched");
  }
  for (const state of deploymentStates) expect(validDeploymentDetail({ ...detail, state, observed_state: state }, detail.deployment_id)).toBe(true);
  expect(validDeploymentDetail({ ...detail, state: "HEALTHY" } as unknown as DeploymentDetail, detail.deployment_id)).toBe(false);
  expect(validDeploymentDetail(detail, "another")).toBe(false);
  expect(validManagementEndpoint({ ...route, endpoint_id: "Bad/endpoint" })).toBe(false);
  expect(routeMatch(current, route, row(current))).toBe("matched");
  expect(routeMatch(current, route, { ...row(current), route_revision: 3 })).toBe("SQL observations disagree");
  expect(gatewayMatches(route, gatewayDetail)).toBe(true);
  expect(gatewayMatches(route, { ...gatewayDetail, generation: 3 })).toBe(false);
  expect(validateReturnTo(`${workspace}/endpoints/${endpoint}`)).toBe(`${workspace}/endpoints/${endpoint}`);
  const portal = `/portal/endpoints/${endpoint}/playground?deployment=deployment-one&generation=2`;
  expect(validateReturnTo(portal)).toBe(portal);
  expect(validateReturnTo(`${portal}&generation=3`)).toBeNull();
});

it.each([
  ["binding digest", "summary"],
  ["approval digest", "approvals"],
  ["evaluation decision", "evaluation-results"],
  ["lineage digest", "lineage"],
] as const)("B6-V10–V12/V15: blocks rollout on conflicting %s", async (_subject, operation) => {
  const ui = await mount(`${workspace}/new`, (url, options) => {
    expect(options?.method).not.toBe("POST");
    if (operation === "summary" && url.pathname === registry) return json(page([{ ...binding, binding_digest: manifest }]));
    if (operation === "approvals" && url.pathname.endsWith("/approvals")) return json(page([{ ...approval, report_digest: manifest }]));
    if (operation === "evaluation-results" && url.pathname.endsWith("/evaluation-results")) return json(page([{ ...evaluation, decision: "REJECTED_BY_POLICY" }]));
    if (operation === "lineage" && url.pathname.endsWith("/lineage")) return json({
      ...completeLineage, dataset: { ...completeLineage.dataset, content_digest: manifest },
    });
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await ui.until(() => expect(ui.control("Read governance evidence")).toBeDefined());
    await act(async () => ui.setInputValue(find(ui.container, el => el.tagName === "TEXTAREA")!, handoff));
    await ui.click(ui.control("Read governance evidence"));
    await ui.until(() =>
      expect(ui.container.textContent).toContain(evaluation.evaluation_id));
    expect(!!ui.byId("rollout-governance-verified")).toBe(false);
    expect(ui.control("Review rollout") === undefined).toBe(true);
  } finally { await ui.close(); }
});

it("B6-V21/V57: rechecks live deployment authorization and clears the review on session end", async () => {
  let posts = 0;
  const access = { grants: [...permissions], management: capabilities, gateway: false };
  const ui = await mount(`${workspace}/new`, (url, options) => {
    if (options?.method === "POST") posts++;
    return governanceRead(url.pathname) ?? unavailable();
  }, access);
  try {
    await configureRollout(ui);
    await ui.click(ui.control("Review rollout"));
    access.grants = ["ml:deployment:read", "ml:model:read"];
    await act(async () => { await ui.runtime.sessionManager.refreshPrincipal(); });
    expect(!!ui.byId("confirm-dialog-confirm")).toBe(false);
    expect(ui.control("Review rollout")?.disabled).toBe(true);
    expect(posts).toBe(0);
    await act(async () => { await ui.runtime.sessionManager.logout(); });
    expect(!!ui.byId("rollout-governance-verified")).toBe(false);
    expect(!!ui.byId("deployment-recovery-notice")).toBe(false);
  } finally { await ui.close(); }
});

it.each(["model-registry", "deployment-submit"])("requires fresh wizard evidence after rollout loses %s", async revoked => {
  const writes: RequestInit[] = [];
  let bindingReads = 0;
  let routeReads = 0;
  const ui = await mount(`${workspace}/new`, (url, options) => {
    if (url.pathname === `${registry}/${binding.binding_id}`) bindingReads++;
    if (url.pathname === `${api}/endpoints/${endpoint}`) routeReads++;
    if (url.pathname === api && options?.method === "POST") {
      writes.push(options);
      return json({ deployment_id: "deployment-new", generation: 1, state: "REQUESTED" }, 202);
    }
    if (url.pathname === `${api}/deployment-new`) return json({
      ...detail, deployment_id: "deployment-new", generation: 1, state: "REQUESTED", observed_state: "REQUESTED",
    });
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await configureRollout(ui);
    await ui.click(ui.control("Review rollout"));
    const stale = ui.byId("confirm-dialog-confirm")!;
    const before = { bindingReads, routeReads };
    await ui.setCapabilities(capabilities.filter(capability => capability !== revoked));
    expect(ui.byId("confirm-dialog-confirm")).toBeUndefined();
    await ui.click(stale);
    expect(writes).toHaveLength(0);
    await ui.setCapabilities(capabilities);
    expect(ui.byId("confirm-dialog-confirm")).toBeUndefined();
    if (ui.control("Back to endpoint")) await ui.click(ui.control("Back to endpoint"));
    if (ui.control("Back to governance")) await ui.click(ui.control("Back to governance"));
    await configureRollout(ui);
    expect(bindingReads).toBeGreaterThan(before.bindingReads);
    expect(routeReads).toBeGreaterThan(before.routeReads);
    await ui.click(ui.control("Review rollout"));
    await ui.click(ui.byId("confirm-dialog-confirm"));
    await ui.until(() => expect(ui.byId("deployment-admitted")?.textContent).toContain("Exact identity readback matched"));
    expect(writes).toHaveLength(1);
  } finally { await ui.close(); }
});

it.each([409, 429, 503])("B6-V28/V31/V48: rollback HTTP %s never replays", async status => {
  let posts = 0;
  const ui = await mount(`${workspace}/deployment-old`, (url, options) => {
    if (options?.method === "POST") { posts++; return unavailable(status); }
    if (url.pathname === `${api}/deployment-old`) return json(historical);
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json(route);
    if (url.pathname.endsWith("/history")) return json(page([row(current), row(historical)]));
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await ui.until(() => expect(ui.control("Use this generation as rollback target") !== undefined).toBe(true));
    await ui.click(ui.control("Use this generation as rollback target"));
    await ui.until(() => expect(ui.control("Review rollback")?.disabled).toBe(false));
    await ui.click(ui.control("Review rollback"));
    await ui.click(ui.byId("confirm-dialog-confirm"));
    if (status === 503) {
      await ui.until(() => expect(!!ui.byId("deployment-recovery-notice")).toBe(true));
      await ui.click(ui.control("All deployments", "A"));
      await ui.click(ui.control("New rollout", "A"));
      expect(ui.byId("deployment-recovery-notice")?.textContent).toContain("Competing rollout and rollback requests are blocked");
      await configureRollout(ui, true);
    } else {
      await ui.until(() => expect(ui.container.textContent).toContain(`status=${status}`));
      expect(!!ui.byId("deployment-recovery-notice")).toBe(false);
    }
    expect(posts).toBe(1);
  } finally { await ui.close(); }
});

it.each(["timeout", "network"] as const)("an unresolved %s create holds the same mutation lock on the historical rollback route", async failure => {
  const posts: string[] = [];
  const ui = await mount(`${workspace}/new`, (url, options) => {
    if (options?.method === "POST") {
      posts.push(url.pathname);
      if (failure === "timeout") return new Promise<Response>(() => {});
      throw new TypeError("Synthetic interruption");
    }
    if (url.pathname === `${api}/deployment-old`) return json(historical);
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json(route);
    if (url.pathname.endsWith("/history")) return json(page([row(current), row(historical)]));
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await configureRollout(ui);
    await ui.click(ui.control("Review rollout"));
    if (failure === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await ui.click(ui.byId("confirm-dialog-confirm"));
      if (failure === "timeout") {
        expect(posts).toEqual([api]);
        await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS); });
      }
    } finally { vi.useRealTimers(); }
    await ui.until(() => expect(!!ui.byId("deployment-recovery-notice")).toBe(true));
    await ui.click(ui.control("Review endpoint history", "A"));
    await ui.until(() => expect(ui.control("1 · deployment-old", "A") !== undefined).toBe(true));
    await ui.click(ui.control("1 · deployment-old", "A"));
    await ui.until(() => expect(ui.control("Use this generation as rollback target")?.disabled).toBe(true));
    expect(posts).toEqual([api]);
  } finally { await ui.close(); }
});

it("retains a dataset contradiction across incomplete or denied lineage, until exact agreement", async () => {
  const mismatched = { ...completeLineage, dataset: { ...completeLineage.dataset, content_digest: manifest } };
  let lineageReply = () => json(lineage);
  let posts = 0;
  const ui = await mount(`${workspace}/new`, (url, options) => {
    if (options?.method === "POST") { posts++; return unavailable(409); }
    if (url.pathname.endsWith("/lineage")) return lineageReply();
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await configureRollout(ui);
    await ui.click(ui.control("Review rollout"));
    lineageReply = () => json(mismatched);
    await ui.click(ui.control("Refresh governance evidence"));
    await ui.until(() => expect(ui.container.textContent).toContain("Read matching authorized lineage"));
    expect(ui.control("Review rollout")?.disabled).toBe(true);
    expect(!!ui.byId("confirm-dialog-confirm")).toBe(false);

    lineageReply = () => unavailable(403);
    await ui.click(ui.control("Refresh governance evidence"));
    await ui.until(() => expect(ui.container.textContent).toContain("status=403"));
    expect(ui.control("Review rollout")?.disabled).toBe(true);
    expect(ui.container.textContent).toContain("Read matching authorized lineage");

    lineageReply = () => json(lineage);
    await ui.click(ui.control("Refresh governance evidence"));
    await ui.until(() => expect(ui.container.textContent).toContain("dataset comparison unavailable"));
    expect(ui.control("Review rollout")?.disabled).toBe(true);
    expect(posts).toBe(0);

    lineageReply = () => json(completeLineage);
    await ui.click(ui.control("Refresh governance evidence"));
    await ui.until(() => expect(ui.control("Review rollout")?.disabled).toBe(false));
    expect(!!ui.byId("confirm-dialog-confirm")).toBe(false);
    await ui.click(ui.control("Review rollout"));
    await ui.click(ui.byId("confirm-dialog-confirm"));
    await ui.until(() => expect(posts).toBe(1));
  } finally { await ui.close(); }
});

it("retains fixed route contradictions across missing history, while recovering from a route revision change", async () => {
  let rows = [row(current)];
  let assignment = route;
  let gatewayReads = 0;
  const ui = await mount(`${workspace}/${current.deployment_id}`, url => {
    if (url.pathname === `${api}/${current.deployment_id}`) return json(current);
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json(assignment);
    if (url.pathname.endsWith("/history")) return json(page(rows));
    if (url.pathname.endsWith(`/prediction/endpoints/${endpoint}`)) {
      gatewayReads++;
      return json({ ...gatewayDetail, route_revision: assignment.route_revision });
    }
    return unavailable();
  });
  try {
    await ui.until(() => expect(!!ui.byId("deployment-portal-handoff")).toBe(true));
    rows = [{ ...row(current), manifest_digest: "f".repeat(64) }];
    await ui.click(ui.control("Refresh SQL route evidence"));
    await ui.until(() => expect(ui.byId("deployment-route-verification")?.textContent).toContain("Fixed deployment identity conflict"));
    const beforeMissing = gatewayReads;

    rows = [];
    assignment = { ...route, route_revision: 5 };
    await ui.click(ui.control("Refresh SQL route evidence"));
    await ui.until(() => {
      expect(ui.byId("deployment-route-assignment")?.textContent).toContain("revision 5");
      expect(ui.container.textContent).not.toContain("Reading authorized metadata");
    });
    expect(ui.byId("deployment-route-verification")?.textContent).toContain("Fixed deployment identity conflict");
    expect(!!ui.byId("deployment-portal-handoff")).toBe(false);
    expect(gatewayReads).toBe(beforeMissing);

    rows = [row(current, 5)];
    await ui.click(ui.control("Refresh SQL route evidence"));
    await ui.until(() => expect(!!ui.byId("deployment-portal-handoff")).toBe(true));
    assignment = { ...route, route_revision: 6 };
    await ui.click(ui.control("Refresh SQL route evidence"));
    await ui.until(() => expect(ui.byId("deployment-route-verification")?.textContent).toBe("SQL observations disagree"));
    rows = [];
    await ui.click(ui.control("Refresh SQL route evidence"));
    await ui.until(() => expect(!!ui.byId("deployment-portal-handoff")).toBe(true));
  } finally { await ui.close(); }
});

it.each([403, 404, 429, 503, 200])("observes route failure HTTP %s without reporting a failed deployment or showing a stale route", async status => {
  let observe = false;
  let routeReads = 0;
  let posts = 0;
  const ui = await mount(`${workspace}/${current.deployment_id}`, (url, options) => {
    if (options?.method === "POST") posts++;
    if (url.pathname === `${api}/${current.deployment_id}`) return json(current);
    if (url.pathname.endsWith("/history")) return json(page([row(current)]));
    if (url.pathname === `${api}/endpoints/${endpoint}`) {
      if (!observe) return json(route);
      routeReads++;
      if (status === 429) return new Response("{}", { status, headers: {
        "Content-Type": "application/json", "Retry-After": "130",
      } });
      return status === 200 ? json({ ...route, readiness: "unrecognized" }) : unavailable(status);
    }
    if (url.pathname.endsWith(`/prediction/endpoints/${endpoint}`)) return json(gatewayDetail);
    return unavailable();
  });
  try {
    await ui.until(() => expect(!!ui.byId("deployment-portal-handoff")).toBe(true));
    observe = true;
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.container.textContent).toContain("Route observation unavailable"));
    expect(!!ui.byId("deployment-portal-handoff")).toBe(false);
    expect(ui.byId("deployment-state")?.textContent).not.toBe("FAILED");
    if (status === 429) {
      expect(ui.container.textContent).toContain("delay of 130 seconds");
      expect(ui.container.textContent).toContain("Observation budget elapsed");
      expect(routeReads).toBe(1);
    } else if (status === 200 || status === 503) {
      expect(ui.container.textContent).toContain(status === 200 ? "INVALID_RESPONSE" : "status=503");
      await ui.click(ui.control("Stop observing"));
    } else {
      expect(ui.container.textContent).toContain(`status=${status}`);
      expect(ui.control("Resume observation") !== undefined).toBe(true);
    }
    observe = false;
    await ui.click(ui.control("Resume observation"));
    await ui.until(() => expect(!!ui.byId("deployment-portal-handoff")).toBe(true));
    expect(posts).toBe(0);
  } finally { await ui.close(); }
});

it.each(["active", "unassigned", "inconsistent"] as const)("historical review with an %s endpoint uses exact model identity and defers admission to Management", async routeState => {
  const admission = { deployment_id: "deployment-new", generation: 3, state: "REQUESTED" };
  const posts: RequestInit[] = [];
  const ui = await mount(`${workspace}/${historical.deployment_id}`, (url, options) => {
    if (options?.method === "POST") {
      expect(url.pathname).toBe(`${api}/${historical.deployment_id}/rollback`);
      posts.push(options);
      return json(admission, 202);
    }
    if (url.pathname === `${api}/${historical.deployment_id}`) return json(historical);
    if (url.pathname === `${api}/${admission.deployment_id}`) return json({ ...historical, ...admission, observed_state: admission.state });
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json(routeState === "active" ? route : { ...unassigned, route_state: routeState });
    if (url.pathname.endsWith("/history")) return json(page(routeState === "active" ? [row(current), row(historical)] : [row(historical)]));
    expect(url.pathname.startsWith(registry)).toBe(false);
    return unavailable();
  }, { grants: ["ml:deploy"], management: ["deployment-submit"], gateway: false });
  try {
    await ui.until(() => expect(ui.control("Use this generation as rollback target") !== undefined).toBe(true));
    await ui.click(ui.control("Use this generation as rollback target"));
    await ui.until(() => expect(ui.byId("deployment-action-review")?.textContent).toContain(`Fixed model ${binding.registered_name}@1`));
    if (routeState === "inconsistent") {
      expect(ui.control("Review rollback")?.disabled).toBe(true);
      expect(posts).toHaveLength(0);
      return;
    }
    expect(ui.byId("deployment-action-review")?.textContent).toContain(routeState === "unassigned"
      ? "Historical redeployment to an unassigned endpoint" : "Replacement of the currently assigned generation");
    await ui.click(ui.control("Review rollback"));
    await ui.click(ui.byId("confirm-dialog-confirm"));
    await ui.until(() => expect(ui.byId("deployment-admitted")?.textContent).toContain("generation 3. Exact identity readback matched"));
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toBeUndefined();
    expect(new Headers(posts[0]?.headers).has("Idempotency-Key")).toBe(false);
  } finally { await ui.close(); }
});

it("sends exact supported deployment filters and resets the offset on filter change", async () => {
  const requests: URLSearchParams[] = [];
  const ui = await mount(workspace, url => {
    if (url.pathname !== api) return unavailable();
    requests.push(url.searchParams);
    const offset = Number(url.searchParams.get("offset"));
    const state = url.searchParams.get("state");
    const record = row(state === "RETIRED" ? historical : current);
    return json(page([record], offset, offset === 0 ? 25 : null));
  });
  try {
    await ui.until(() => expect(ui.control("Next page")?.disabled).toBe(false));
    const form = find(ui.container, el => el.tagName === "FORM")!;
    const controls = new Map<string, string>([["endpoint", endpoint], ["state", "ACTIVE"], ["environment", "staging"]]);
    vi.stubGlobal("FormData", class {
      get(name: string) { return controls.get(name) ?? null; }
    });
    await act(async () => submitForm(form));
    const expected = { endpoint_id: endpoint, state: "ACTIVE", environment: "staging", offset: "0" };
    await ui.until(() => expect(Object.fromEntries(requests.at(-1)!)).toEqual(expected));
    await ui.until(() => expect(ui.control("Next page")?.disabled).toBe(false));
    await ui.click(ui.control("Next page"));
    await ui.until(() => expect(Object.fromEntries(requests.at(-1)!)).toEqual({ ...expected, offset: "25" }));
    controls.set("state", "RETIRED");
    await act(async () => submitForm(form));
    await ui.until(() => expect(Object.fromEntries(requests.at(-1)!)).toEqual({ ...expected, state: "RETIRED" }));
  } finally { await ui.close(); }
});

it.each(["stop", "budget"] as const)("ends local observation by %s and aborts the in-flight read without a mutation", async end => {
  let observe = false;
  let posts = 0;
  let observedSignal: AbortSignal | null | undefined;
  const ui = await mount(`${workspace}/${current.deployment_id}`, (url, options) => {
    if (options?.method === "POST") posts++;
    if (url.pathname === `${api}/${current.deployment_id}`) {
      if (!observe) return json(current);
      observedSignal = options?.signal;
      return new Promise<Response>(() => {});
    }
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json(route);
    if (url.pathname.endsWith("/history")) return json(page([row(current)]));
    return unavailable();
  }, { grants: ["ml:deployment:read"], management: ["deployment-read"], gateway: false });
  try {
    await ui.until(() => expect(ui.control("Start observing")?.disabled).toBe(false));
    observe = true;
    if (end === "budget") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await ui.click(ui.control("Start observing"));
    if (end === "stop") {
      await ui.until(() => expect(observedSignal?.aborted).toBe(false));
      await ui.click(ui.control("Stop observing"));
      await ui.until(() => expect(observedSignal?.aborted).toBe(true));
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(observedSignal?.aborted).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_OBSERVATION_BUDGET_MS); });
      expect(ui.container.textContent).toContain("Observation budget elapsed");
      expect(observedSignal?.aborted).toBe(true);
    }
    expect(ui.control("Resume observation") !== undefined).toBe(true);
    expect(posts).toBe(0);
    expect(ui.byId("deployment-state")?.textContent).not.toBe("FAILED");
  } finally {
    vi.useRealTimers();
    await ui.close();
  }
});

it("does not publish a late admission after a session transition", async () => {
  let posts = 0;
  let release: ((response: Response) => void) | undefined;
  let admittedReads = 0;
  const ui = await mount(`${workspace}/new`, (url, options) => {
    if (options?.method === "POST") {
      posts++;
      return new Promise<Response>(resolve => { release = resolve; });
    }
    if (url.pathname === `${api}/deployment-late`) admittedReads++;
    return governanceRead(url.pathname) ?? unavailable();
  });
  try {
    await configureRollout(ui);
    await ui.click(ui.control("Review rollout"));
    await ui.click(ui.byId("confirm-dialog-confirm"));
    await ui.until(() => expect(posts).toBe(1));
    const before = ui.runtime.sessionManager.getSnapshot().epoch;
    await act(async () => { await ui.runtime.sessionManager.logout(); });
    await act(async () => {
      ui.runtime.sessionManager.resetIdentityDiscovery();
      await ui.runtime.sessionManager.login({ tenant_id: "fixture", username: "fixture", password: "synthetic" }, { requireDiscoveredIdentity: false });
    });
    expect(ui.runtime.sessionManager.getSnapshot().epoch).toBeGreaterThan(before);
    await act(async () => { release!(json({ deployment_id: "deployment-late", generation: 1, state: "REQUESTED" }, 202)); });
    expect(!!ui.byId("deployment-admitted")).toBe(false);
    expect(!!ui.byId("deployment-recovery-notice")).toBe(false);
    expect(admittedReads).toBe(0);
  } finally { await ui.close(); }
});

it("compares B1 prediction provenance against a verified deployment handoff", async () => {
  let predictions = 0;
  let gatewayReads = 0;
  const ui = await mount(`${workspace}/${current.deployment_id}`, (url, options) => {
    if (url.pathname === `${api}/${current.deployment_id}`) return json(current);
    if (url.pathname === `${api}/endpoints/${endpoint}`) return json(route);
    if (url.pathname.endsWith("/history")) return json(page([row(current)]));
    if (url.pathname.endsWith(`/prediction/endpoints/${endpoint}`)) { gatewayReads++; return json(gatewayDetail); }
    if (url.pathname.endsWith("/prediction/predict") && options?.method === "POST") {
      predictions++;
      return json({ request_id: "req-prediction", predictions: [],
        provenance: { endpoint_id: endpoint, deployment_id: "deployment-newer", generation: 3,
          registered_model: binding.registered_name, model_version: "2", input_schema_version: gatewayDetail.input_schema_version,
          spec_digest: manifest, manifest_digest: "f".repeat(64), pod_uid: "" } });
    }
    return unavailable();
  });
  try {
    await ui.until(() => expect(!!ui.byId("deployment-portal-handoff")).toBe(true));
    const readsBeforeNavigation = gatewayReads;
    await ui.click(ui.control("Inspect current endpoint in Prediction Portal", "A"));
    await ui.until(() => expect(ui.byId("deployment-discovery-comparison")?.textContent).toContain("Matches the reviewed deployment"));
    expect(gatewayReads).toBeGreaterThan(readsBeforeNavigation);
    await ui.click(ui.byId("portal-open-playground-cta"));
    await ui.until(() => expect(ui.byId("submit-prediction-button")?.disabled).toBe(false));
    expect(predictions).toBe(0);
    await ui.click(ui.byId("submit-prediction-button"));
    await ui.until(() => expect(ui.byId("deployment-prediction-comparison")?.textContent).toContain("Prediction provenance and the submit-time discovery differ"));
    expect(ui.byId("deployment-prediction-comparison")?.textContent).toContain("deployment-newer, generation 3");
    expect(ui.byId("deployment-prediction-comparison")?.textContent).not.toContain("Matches the reviewed deployment");
    expect(predictions).toBe(1);
  } finally { await ui.close(); }
});
