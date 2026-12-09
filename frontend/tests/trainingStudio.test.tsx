import { act, StrictMode } from "react";
import { expect, it, vi } from "vitest";
import type { DatasetMetadata, TrainingJobDetailResponse, TrainingJobSpec, TrainingRecipeDetail } from "../src/api/management/client";
import { App } from "../src/app/App";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { datasetCompatibility, parseDatasetHandoff, validTrainingMetrics, validTrainingEvaluation } from "../src/features/training/trainingDomain";
import { TRAINING_IDEMPOTENCY_RETENTION_MS } from "../src/shared/retry/retryPolicy";
import { installReactStrictModeDom, TestElement, TestEvent, type TestNode } from "./helpers/reactStrictModeDom";

const origin = "http://127.0.0.1:8080";
const recipesPath = "/studio/training/recipes";
const recipePath = `${recipesPath}/nn_classifier/versions/1.0.0`;
const jobsPath = "/studio/training/jobs";
const trainingApi = "/mgmt/api/v1/training";
const jobApi = `${trainingApi}/jobs/train-one`;
const jobPath = `${jobsPath}/train-one`;
const digest = "a".repeat(64);
const key = { type: "string", minLength: 1 };
const metadata: DatasetMetadata = {
  dataset_id: "dataset-demo", version: "v1", content_digest: digest, visibility: "tenant",
  created_at: 1700000000, lineage_status: "incomplete", builder: null, dataset_schema_version: null,
  feature_schema_version: "1", feature_shape: null, features: ["sensor_a", "sensor_b"],
  signal_order: null, pad_order: null, feature_config: null, samples: { training: 20, validation: 5, test: 5 },
};
const normalizedSpec = {
  schema_version: "1", recipe: { id: "nn_classifier", version: "1.0.0" },
  dataset: { id: metadata.dataset_id, version: metadata.version },
  model: { architecture: "mlp_v1", config: { hidden_dims: [8], dropout: 0 } },
  training: { epochs: 2, batch_size: 4, seed: 43, learning_rate: 0.01, weight_decay: 0 },
  resource_profile_id: "cpu-small-v1",
} as const;
const recipe = {
  recipe: normalizedSpec.recipe, architecture: "mlp_v1", input_schema_version: "1", dataset_schema_version: null,
  feature_shape: [2], resource_profile_id: "cpu-small-v1", evaluator_version: "mlp-v1",
  artifact_profile: "example", output_schema_version: "example", evaluation_policy: "example",
  evaluation_policy_configurable: false, dataset_requirements: "sensor_a, sensor_b",
  submit_example: { spec: normalizedSpec, retry_of_job_id: null },
  spec_schema: {
    type: "object", additionalProperties: false, required: Object.keys(normalizedSpec),
    properties: {
      schema_version: { type: "string", const: "1" },
      recipe: { type: "object", const: normalizedSpec.recipe },
      dataset: { type: "object", required: ["id", "version"], additionalProperties: false, properties: { id: key, version: key } },
      model: { type: "object", required: ["architecture", "config"], additionalProperties: false,
        properties: { architecture: { type: "string", const: "mlp_v1" }, config: {
          type: "object", additionalProperties: false,
          properties: { hidden_dims: { type: "array", items: { type: "integer" } }, dropout: { type: "number" } },
        } } },
      training: { type: "object", additionalProperties: false, properties: {
        epochs: { type: "integer", minimum: 1 }, batch_size: { type: "integer" }, seed: { type: "integer" },
        learning_rate: { type: "number" }, weight_decay: { type: "number" },
      } },
      resource_profile_id: { type: "string", const: "cpu-small-v1" },
    },
  },
} as unknown as TrainingRecipeDetail;
const stored = {
  ...normalizedSpec, dataset: { ...normalizedSpec.dataset, content_digest: digest }, job_id: "train-one", spec_digest: "b".repeat(64),
  evaluation_policy: recipe.evaluation_policy, feature_schema_version: "1", output_contract_version: "example", retry_of_job_id: null,
} as unknown as TrainingJobSpec;
const job: TrainingJobDetailResponse = {
  job_id: stored.job_id, state: "QUEUED", phase: "PENDING", attempt_id: "attempt-one", revision: 0,
  created_at: 1700000000, retry_of_job_id: null, error_code: null, model_binding_id: null, status_url: jobApi,
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json", "X-Request-ID": "req-training" },
});
const empty = { items: [], limit: 25, offset: 0, next_offset: null };

function find(node: TestNode, predicate: (element: TestElement) => boolean): TestElement | undefined {
  if (node instanceof TestElement && predicate(node)) return node;
  for (const child of node.childNodes) {
    const result = find(child, predicate);
    if (result) return result;
  }
  return undefined;
}

async function mount(initialPath: string, permissions: string[], capabilities: string[],
  handle: (path: string, request?: RequestInit) => Response | Promise<Response>) {
  const dom = installReactStrictModeDom();
  vi.stubGlobal("location", new URL(initialPath, origin));
  const info = {
    service: "management" as const, swagger_url: "/mgmt/docs", redoc_url: "/mgmt/redoc",
    openapi_url: "/mgmt/openapi.json", capabilities_url: "/mgmt/api/v1/platform/capabilities",
    identity: { login_url: "/mgmt/api/v1/identity/login", logout_url: "/mgmt/api/v1/identity/logout", me_url: "/mgmt/api/v1/identity/me" },
    sign_in: "POST /mgmt/api/v1/identity/login",
  };
  const runtime = createFrontendRuntime({ origin, fetchImpl: async (input, request) => {
    const path = new URL(String(input), origin).pathname;
    if (path.endsWith("/platform/info")) return json(info);
    if (path.endsWith("/identity/login")) return json({ access_token: "synthetic-training", token_type: "bearer", expires_in: 3600 });
    if (path.endsWith("/identity/me")) return json({ user_id: "fixture-user", tenant_id: "fixture-tenant", username: "fixture-user", permissions });
    if (path.endsWith("/identity/logout")) return new Response(null, { status: 204 });
    return handle(path, request);
  } });
  runtime.sessionManager.applyIdentityDiscovery(info, null);
  await runtime.sessionManager.login({ tenant_id: "fixture-tenant", username: "fixture-user", password: "fixture" });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container as unknown as HTMLElement);
  const setCapabilities = (ids: string[]) => act(async () => root.render(<StrictMode><App runtime={runtime} initialPath={initialPath} capabilitiesOverride={{
    management: { status: "available", requestId: null, items: ids.map(id => ({
      id, method: "GET", url: trainingApi, description: id, known: true, exposedInProxy: true,
    })) },
    prediction: { status: "empty", requestId: null, items: [] },
  }} /></StrictMode>));
  await setCapabilities(capabilities);
  const byId = (id: string) => find(dom.container, element => element.getAttribute("data-testid") === id);
  const control = (name: string, tag = "BUTTON") => find(dom.container, element =>
    element.tagName === tag && element.textContent.trim() === name);
  return { ...dom, runtime, byId, control, setCapabilities,
    until: (assert: () => void) => vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)); });
      assert();
    }),
    click: async (element: TestElement | undefined, count = 1) => {
      expect(element).toBeDefined();
      await act(async () => {
        for (let i = 0; i < count; i++) element!.dispatchEvent(Object.assign(new TestEvent("click", { bubbles: true }), { button: 0 }));
      });
    },
    close: async () => {
      await act(async () => {
        root.unmount();
        runtime.dispose();
        await Promise.resolve();
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      });
      vi.unstubAllGlobals();
      dom.teardown();
    },
  };
}

function recipeRead(path: string) {
  if (path.startsWith(`${trainingApi}/recipes/`)) return json(recipe);
  if (path.endsWith("/resource-profiles")) return json([{ resource_profile_id: "cpu-small-v1", device: "cpu", recipes: [recipe.recipe] }]);
  if (path.endsWith("/datasets")) return json({ ...empty, items: [{ dataset_id: metadata.dataset_id, version_count: 1, last_published_at: 1700000000 }] });
  if (path.endsWith("/versions")) return json({ ...empty, items: [metadata] });
  if (path.endsWith("/versions/v1")) return json(metadata);
  return null;
}

async function selectProfile(ui: Awaited<ReturnType<typeof mount>>) {
  let profile!: TestElement;
  await ui.until(() => {
    profile = find(ui.container, element => element.tagName === "SELECT" && element.textContent.includes("Select resource profile"))!;
    expect(profile).toBeDefined();
  });
  await act(async () => {
    profile.value = "cpu-small-v1";
    profile.dispatchEvent(new TestEvent("change", { bubbles: true }));
  });
}

async function review(ui: Awaited<ReturnType<typeof mount>>) {
  await selectProfile(ui);
  await ui.until(() => expect(ui.byId("training-dataset-families-select-dataset-demo")).toBeDefined());
  await ui.click(ui.byId("training-dataset-families-select-dataset-demo"));
  await ui.until(() => expect(ui.byId("training-dataset-versions-select-v1")).toBeDefined());
  await ui.click(ui.byId("training-dataset-versions-select-v1"));
  await ui.until(() => expect(ui.control("Use this dataset")).toBeDefined());
  await ui.click(ui.control("Use this dataset"));
  await ui.click(ui.byId("training-to-configure"));
  await ui.click(ui.byId("training-to-review"));
  await ui.until(() => expect(ui.byId("training-preview")).toBeDefined());
  await ui.click(ui.control("Review and submit training"));
}

it("requires the returned recipe identity and reassesses the dataset when changing recipes", async () => {
  const alternate = { ...recipe, recipe: { ...recipe.recipe, version: "2.0.0" } };
  let incorrect = true;
  const ui = await mount(recipePath, ["ml:train"], ["training"], path => {
    if (path === `${trainingApi}/recipes`) return json([recipe, alternate]);
    if (path.endsWith("/nn_classifier/versions/2.0.0")) {
      return incorrect ? json(recipe) : json({
        ...alternate, input_schema_version: "incompatible-schema",
        submit_example: { spec: { ...normalizedSpec, recipe: alternate.recipe }, retry_of_job_id: null },
      });
    }
    if (path.endsWith("/resource-profiles")) {
      return json([{ resource_profile_id: "cpu-small-v1", device: "cpu", recipes: [recipe.recipe, alternate.recipe] }]);
    }
    return recipeRead(path) ?? json(empty);
  });
  try {
    await review(ui);
    await ui.click(ui.control("Cancel"));
    await ui.click(ui.control("All recipes", "A"));
    await ui.until(() => expect(ui.byId("configure-training-nn_classifier-2.0.0")).toBeDefined());
    expect(ui.byId("configure-training-nn_classifier-1.0.0")).toBeDefined();
    expect(ui.container.textContent).toContain("Profiles identify admission eligibility.");
    await ui.click(ui.byId("configure-training-nn_classifier-2.0.0"));
    await ui.until(() => expect(ui.container.textContent).toContain("Invalid response"));
    expect(ui.byId("training-preview")).toBeUndefined();
    incorrect = false;
    await ui.click(ui.control("Retry"));
    await selectProfile(ui);
    expect(ui.control("Use this dataset")).toBeUndefined();
    await ui.until(() => expect(ui.byId("training-dataset-families-select-dataset-demo")).toBeDefined());
    await ui.click(ui.byId("training-dataset-families-select-dataset-demo"));
    await ui.until(() => expect(ui.byId("training-dataset-versions-select-v1")).toBeDefined());
    await ui.click(ui.byId("training-dataset-versions-select-v1"));
    await ui.until(() => expect(ui.byId("training-dataset-readback")?.textContent).toContain("incompatible"));
    expect(ui.byId("training-preview")).toBeUndefined();
  } finally { await ui.close(); }
});

it("prevents recipe discovery and submission on a deep link without the training capability", async () => {
  let reads = 0;
  const ui = await mount(recipePath, ["predict:invoke"], [], path => {
    if (path.startsWith(trainingApi)) reads += 1;
    return json(empty);
  });
  try {
    await ui.until(() => expect(ui.byId("forbidden-state")).toBeDefined());
    expect(ui.byId("training-preview")).toBeUndefined();
    expect(reads).toBe(0);
  } finally { await ui.close(); }
});

it("keeps one captured training admission across navigation, auth rejection, and an invalid 202", async () => {
  const posts: Array<{ key: string | null; body: string }> = [];
  let resolvePost!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { resolvePost = resolve; });
  let deny = false;

  const ui = await mount(recipePath, ["ml:train"], ["training"], (path, request) => {
    if (path === `${trainingApi}/jobs` && request?.method === "POST") {
      posts.push({ key: new Headers(request.headers).get("Idempotency-Key"), body: String(request.body) });
      return posts.length === 1 ? pending : posts.length === 2 ? json({ ...job, status_url: "https://example.invalid/not-a-job" }, 202) : json(job, 202);
    }
    if (path === `${jobApi}/spec`) return json({ ...stored, dataset: { ...stored.dataset, content_digest: "f".repeat(64) } });
    if (deny && path.includes("/versions/v1")) return json({ code: "FORBIDDEN" }, 403);
    return recipeRead(path) ?? json(empty);
  });
  try {
    await review(ui);
    await ui.click(ui.control("Submit training job"), 2);
    await ui.until(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.key).toBeTruthy();
    await ui.click(ui.byId("nav-link-studio-training-jobs"));
    await act(async () => { resolvePost(json({ code: "UNAVAILABLE" }, 503)); });
    await ui.until(() => expect(ui.control("Recover training admission")).toBeDefined());
    deny = true;
    await ui.click(ui.control("Recover training admission"));
    await ui.until(() => expect(ui.control("Review abandonment")).toBeDefined());
    expect(posts).toHaveLength(1);
    deny = false;
    await ui.click(ui.control("Recover training admission"));
    await ui.until(() => expect(posts).toHaveLength(2));
    await ui.until(() => expect(ui.control("Recover training admission")).toBeDefined());
    await ui.click(ui.control("Recover training admission"));
    await ui.until(() => expect(ui.container.textContent).toContain("Inconsistent admitted training specification"));
    expect(posts).toEqual([posts[0], posts[0], posts[0]]);
    expect(ui.control("Open admitted training job", "A")).toBeUndefined();
    await ui.click(ui.control("Dismiss training notice"));
    expect(ui.byId("training-job-state")).toBeUndefined();
  } finally { await ui.close(); }
});

it("blocks progression and model handoff when admitted hyperparameters differ, while showing diagnostic job evidence", async () => {
  const completed = { ...job, state: "SUCCEEDED", model_binding_id: "binding-one" };
  let bindingReads = 0;
  const ui = await mount(recipePath, ["ml:train", "ml:model:read"], ["training", "model-registry"], (path, request) => {
    if (path === `${trainingApi}/jobs`) {
      return request?.method === "POST" ? json(job, 202) : json({ ...empty, items: [{
        ...completed, spec_digest: stored.spec_digest, deadline: job.created_at + 1,
      }] });
    }
    if (path === jobApi) return json(completed);
    if (path.endsWith("/spec")) return json({ ...stored, training: { ...stored.training, epochs: 6 } });
    if (path.endsWith("/attempts")) return json([]);
    if (path.endsWith("/metrics")) return json({ job_id: job.job_id, attempt_id: job.attempt_id, status: "unknown", samples: [] });
    if (path.includes("/model_registry/bindings/")) bindingReads += 1;
    return recipeRead(path) ?? json(empty);
  });
  try {
    await review(ui);
    await ui.click(ui.control("Submit training job"));
    await ui.until(() => expect(ui.container.textContent).toContain("Inconsistent admitted training specification"));
    expect(ui.control("Open admitted training job", "A")).toBeUndefined();
    await ui.click(ui.byId("nav-link-studio-training-jobs"));
    await ui.until(() => expect(ui.control(job.job_id, "A")).toBeDefined());
    await ui.click(ui.control(job.job_id, "A"));
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.byId("training-spec")?.textContent).toContain("Recorded execution specification for diagnosis"));
    expect(ui.byId("training-job-state")?.textContent).toContain("SUCCEEDED");
    expect(ui.byId("training-spec")?.textContent).toContain('"epochs": 6');
    expect(ui.control("Copy experiment reference")).toBeUndefined();
    expect(ui.byId("training-model-handoff")).toBeUndefined();
    expect(bindingReads).toBe(0);
  } finally { await ui.close(); }
});

it("holds an expired admission until confirmed abandonment without sending a replacement", async () => {
  let count = 0;
  const ui = await mount(recipePath, ["ml:train"], ["training"], (path, request) => {
    if (path === `${trainingApi}/jobs` && request?.method === "POST") {
      count += 1;
      return json({ code: "UNAVAILABLE" }, 503);
    }
    return recipeRead(path) ?? json(empty);
  });
  try {
    await review(ui);
    await ui.click(ui.control("Submit training job"));
    await ui.until(() => expect(ui.control("Recover training admission")).toBeDefined());
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + TRAINING_IDEMPOTENCY_RETENTION_MS);
    await ui.click(ui.control("Recover training admission"));
    clock.mockRestore();
    expect(ui.container.textContent).toContain("The replay window elapsed");
    expect(count).toBe(1);
    await ui.click(ui.control("Review abandonment"));
    await ui.click(ui.control("Cancel"));
    expect(ui.control("Recover training admission")).toBeDefined();
    await ui.click(ui.control("Review abandonment"));
    expect(ui.control("Abandon recovery")).toBeDefined();
    await ui.click(ui.control("Abandon recovery"));
    await ui.until(() => expect(ui.control("Recover training admission")).toBeUndefined());
    expect(count).toBe(1);
  } finally { await ui.close(); }
});

it.each([
  ["revoked capability", "TRAINING_ACCESS_REQUIRED"],
  ["revoked then restored capability", "TRAINING_ACCESS_REQUIRED"],
  ["cancelled deadline", "TRAINING_PREFLIGHT_EXPIRED"],
  ["elapsed replay window", "The replay window elapsed"],
])("blocks recovery at dispatch with %s during exact readback", async (condition, explanation) => {
  let posts = 0;
  const captured: Array<{ body: string; key: string | null }> = [];
  const ui = await mount(recipePath, ["ml:train"], ["training"], (path, request) => {
    if (path === `${trainingApi}/jobs` && request?.method === "POST") {
      posts += 1;
      captured.push({ body: String(request.body), key: new Headers(request.headers).get("Idempotency-Key") });
      return json({ code: "UNAVAILABLE" }, 503);
    }
    return recipeRead(path) ?? json(empty);
  });
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const clock = vi.spyOn(Date, "now");
  const deadlineSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 25_000 ? deadline.signal : timeout(ms));
  try {
    await review(ui);
    await ui.click(ui.control("Submit training job"));
    await ui.until(() => expect(ui.control("Recover training admission")).toBeDefined());
    const read = ui.runtime.managementClient.getDatasetVersion.bind(ui.runtime.managementClient);
    let release!: () => void;
    let signalReady!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { signalReady = resolve; });
    const datasetRead = vi.spyOn(ui.runtime.managementClient, "getDatasetVersion").mockImplementation(async (id, version, options) => {
      const authorized = await read(id, version, options);
      signalReady();
      await held;
      return authorized;
    });
    await ui.click(ui.control("Recover training admission"));
    await ready;
    if (condition.startsWith("revoked")) {
      await ui.setCapabilities([]);
      expect(ui.container.textContent).toContain("Training recovery is restricted");
      if (condition === "revoked then restored capability") await ui.setCapabilities(["training"]);
    } else if (condition === "cancelled deadline") {
      deadline.abort();
    } else {
      clock.mockReturnValue(Date.now() + TRAINING_IDEMPOTENCY_RETENTION_MS + 1);
    }
    await act(async () => { release(); });
    if (condition === "revoked capability") await ui.setCapabilities(["training"]);
    await ui.until(() => expect(ui.control("Recover training admission")).toBeDefined());
    expect(posts).toBe(1);
    expect(ui.container.textContent).toContain(explanation);
    expect(ui.control("Review abandonment")).toBeDefined();
    if (condition === "revoked then restored capability") {
      datasetRead.mockRestore();
      const freshRead = vi.spyOn(ui.runtime.managementClient, "getDatasetVersion");
      await ui.click(ui.control("Recover training admission"));
      await ui.until(() => expect(posts).toBe(2));
      expect(freshRead).toHaveBeenCalledTimes(1);
      expect(captured).toEqual([captured[0], captured[0]]);
      expect(captured[0]?.key).toBeTruthy();
    }
  } finally {
    clock.mockRestore();
    deadlineSpy.mockRestore();
    await ui.close();
  }
});

it("allows owner observation without training scope and replaces attempt-qualified metrics", async () => {
  let status = job;
  let wrongAttempt = false;
  const ui = await mount(jobPath, [], [], path => {
    if (path === jobApi) return json(status);
    if (path.endsWith("/spec")) return json(stored);
    if (path.endsWith("/attempts")) return json([
      { attempt_id: job.attempt_id, number: 1, state: "RUNNING", phase: "STARTING", heartbeat_at: null },
      { attempt_id: "attempt-two", number: 2, state: "SUCCEEDED", phase: "COMPLETED", heartbeat_at: null },
    ]);
    if (path.endsWith("/metrics")) return json({
      job_id: job.job_id, attempt_id: wrongAttempt ? job.attempt_id : status.attempt_id, status: "recorded",
      samples: [
        { step: 0, values: { loss: wrongAttempt || status.attempt_id === job.attempt_id ? 1234 : 5678 } },
        { step: 1, values: { accuracy: 0.5 } },
        { step: 3, values: { loss: 10 } },
        { step: 4, values: { loss: 8 } },
      ],
    });
    return json(empty);
  });
  try {
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.byId("training-metric-selector")).toBeDefined());
    const selector = ui.byId("training-metric-selector")!;
    await act(async () => { selector.value = "loss"; selector.dispatchEvent(new TestEvent("change", { bubbles: true })); });
    expect(ui.byId("training-metrics")?.textContent).toContain("1234");
    const chart = ui.byId("training-metric-chart")!;
    expect(find(chart, element => element.getAttribute("data-epoch") === "1")).toBeUndefined();
    expect(find(chart, element => element.getAttribute("data-epoch") === "3")).toBeDefined();
    const x = (step: string) => find(chart, element => element.getAttribute("data-epoch") === step)?.getAttribute("cx");
    expect(find(chart, element => element.getAttribute("x1") === x("0") && element.getAttribute("x2") === x("3"))).toBeUndefined();
    expect(find(chart, element => element.getAttribute("x1") === x("3") && element.getAttribute("x2") === x("4"))).toBeDefined();
    expect(ui.byId("training-spec")?.textContent).toContain(stored.spec_digest);
    expect(ui.control("Request cancellation")).toBeUndefined();
    await ui.click(ui.control("Stop observing"));
    wrongAttempt = true;
    status = { ...job, state: "SUCCEEDED", revision: 2, attempt_id: "attempt-two", model_binding_id: "binding-one" };
    await ui.click(ui.control("Resume observation"));
    await ui.until(() => expect(ui.byId("training-metrics")?.textContent).toContain("Invalid response"));
    expect(ui.byId("training-metrics")?.textContent).not.toContain("1234");
    expect(ui.container.textContent).toContain("Registry evidence requires model read access");
    wrongAttempt = false;
    await ui.click(ui.control("Refresh metrics"));
    await ui.until(() => expect(ui.byId("training-metric-selector")).toBeDefined());
    const newSelector = ui.byId("training-metric-selector")!;
    await act(async () => { newSelector.value = "loss"; newSelector.dispatchEvent(new TestEvent("change", { bubbles: true })); });
    await ui.until(() => expect(ui.byId("training-metrics")?.textContent).toContain("5678"));
    status = { ...status, revision: 3, model_binding_id: null };
    await ui.click(ui.control("Resume observation"));
    await ui.until(() => expect(ui.container.textContent).toContain("No verified model binding is available"));
    expect(ui.byId("training-model-handoff")).toBeUndefined();
  } finally { await ui.close(); }
});

it.each([202, 503])("requests cancellation once and requires fresh status after HTTP %s", async acknowledgement => {
  let cancellationPosts = 0;
  let canRead = true;
  let statusReads = 0;
  let state = job.state;
  const ui = await mount(jobPath, ["ml:cancel"], [], (path, request) => {
    if (path === `${jobApi}/cancel`) {
      expect(new Headers(request?.headers).has("Idempotency-Key")).toBe(false);
      cancellationPosts += 1;
      canRead = false;
      state = "CANCEL_REQUESTED";
      return acknowledgement === 202 ? json({ ...job, state, revision: 1 }, 202) : json({ code: "UNAVAILABLE" }, 503);
    }
    if (path === jobApi) {
      statusReads++;
      return canRead ? json({ ...job, state }) : json({ code: "FORBIDDEN" }, 403);
    }
    if (path.endsWith("/spec")) return json(stored);
    if (path.endsWith("/attempts")) return json([]);
    if (path.endsWith("/metrics")) return json({ job_id: job.job_id, attempt_id: job.attempt_id, status: "unknown", samples: [] });
    return json(empty);
  });
  try {
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.control("Request cancellation")).toBeDefined());
    await ui.click(ui.control("Request cancellation"));
    await ui.click(ui.control("Confirm cancellation"), 2);
    await ui.until(() => expect(ui.container.textContent).toContain("Training status unavailable"));
    expect(cancellationPosts).toBe(1);
    expect(ui.byId("training-job-state")).toBeUndefined();
    expect(ui.control("Review cancellation recovery")).toBeUndefined();
    canRead = true;
    const beforeRecoveryRead = statusReads;
    await ui.click(ui.control("Refresh status"));
    await ui.until(() => expect(ui.byId("training-job-state")?.textContent).toContain("CANCEL_REQUESTED"));
    expect(ui.container.textContent).not.toContain("Cancellation acknowledgement is uncertain");
    expect(ui.control("Review cancellation recovery")).toBeUndefined();
    expect(ui.container.textContent).toContain("Physical termination is pending confirmation");
    expect(ui.control("Request cancellation")).toBeUndefined();
    expect(ui.control("Configure a new job from this run")).toBeUndefined();
    expect(ui.control("Stop observing")).toBeUndefined();
    expect(statusReads - beforeRecoveryRead).toBe(1);
    state = "CANCELLED";
    await ui.click(ui.control("Refresh status"));
    await ui.until(() => expect(ui.byId("training-job-state")?.textContent).toContain("CANCELLED"));
    expect(cancellationPosts).toBe(1);
    expect(statusReads - beforeRecoveryRead).toBe(2);
  } finally { await ui.close(); }
});

it.each(["RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"] as const)(
  "uses a fresh %s readback to distinguish reviewed closure from cancellation evidence",
  async state => {
    let cancellations = 0;
    let readsHealthy = true;
    let currentState: TrainingJobDetailResponse["state"] = "RUNNING";
    const ui = await mount(jobPath, ["ml:cancel"], [], (path, request) => {
      if (path === `${jobApi}/cancel`) {
        expect(new Headers(request?.headers).has("Idempotency-Key")).toBe(false);
        cancellations += 1;
        readsHealthy = false;
        return json({ code: "UNAVAILABLE" }, 503);
      }
      if (path === jobApi) return readsHealthy ? json({ ...job, state: currentState }) : json({ code: "BAD_REQUEST" }, 400);
      if (path.endsWith("/spec")) return json(stored);
      if (path.endsWith("/attempts")) return json([]);
      if (path.endsWith("/metrics")) return json({ job_id: job.job_id, attempt_id: job.attempt_id, status: "unknown", samples: [] });
      return json(empty);
    });
    try {
      await ui.click(ui.control("Start observing"));
      await ui.until(() => expect(ui.control("Request cancellation")).toBeDefined());
      await ui.click(ui.control("Request cancellation"));
      await ui.click(ui.control("Confirm cancellation"));
      await ui.until(() => expect(ui.container.textContent).toContain("Training status unavailable"));
      expect(ui.container.textContent).toContain("Cancellation acknowledgement is uncertain");
      expect(ui.control("Review cancellation recovery")).toBeUndefined();
      expect(ui.control("Request cancellation")).toBeUndefined();
      expect(cancellations).toBe(1);

      readsHealthy = true;
      currentState = state;
      await ui.click(ui.control("Stop observing"));
      await ui.click(ui.control("Resume observation"));
      await ui.until(() => expect(ui.byId("training-job-state")?.textContent).toContain(state));
      if (state === "CANCELLED") {
        expect(ui.container.textContent).not.toContain("Cancellation acknowledgement is uncertain");
        expect(ui.control("Review cancellation recovery")).toBeUndefined();
      } else {
        expect(ui.container.textContent).toContain("Cancellation acknowledgement is uncertain");
        expect(ui.control("Request cancellation")).toBeUndefined();
        await ui.click(ui.control("Review cancellation recovery"));
        expect(ui.byId("confirm-dialog")?.textContent).toContain(state);
        if (state === "RUNNING") {
          expect(ui.byId("confirm-dialog")?.textContent).toContain("may still take effect");
          await ui.click(ui.control("Cancel"));
          expect(ui.container.textContent).toContain("Cancellation acknowledgement is uncertain");
          await ui.click(ui.control("Review cancellation recovery"));
        }
        await ui.click(ui.control("Close recovery"));
        expect(ui.container.textContent).not.toContain("Cancellation acknowledgement is uncertain");
        expect(ui.container.textContent).not.toContain("Cancellation is requested");
        expect(ui.byId("training-job-state")?.textContent).toContain(state);
      }
      expect(cancellations).toBe(1);
      if (state === "RUNNING") {
        await ui.click(ui.control("Request cancellation"));
        expect(cancellations).toBe(1);
        await ui.click(ui.control("Confirm cancellation"));
        await ui.until(() => expect(cancellations).toBe(2));
      } else {
        expect(ui.control("Request cancellation")).toBeUndefined();
      }
    } finally { await ui.close(); }
  },
);

it("creates a separate reviewed retry only after authoritatively reading a terminal origin", async () => {
  let originReads = 0;
  const postKeys: string[] = [];
  const retryId = (number: number) => `train-retry-${number}`;
  const ui = await mount(jobPath, ["ml:train"], ["training"], (path, request) => {
    if (path === jobApi) {
      originReads += 1;
      return json({ ...job, state: "FAILED" });
    }
    if (path === `${jobApi}/spec`) return json(stored);
    if (path === `${trainingApi}/jobs/${retryId(postKeys.length)}/spec`) {
      return json({ ...stored, job_id: retryId(postKeys.length), retry_of_job_id: job.job_id });
    }
    if (path.endsWith("/attempts")) return json([]);
    if (path.endsWith("/metrics")) return json({ job_id: job.job_id, attempt_id: job.attempt_id, status: "unknown", samples: [] });
    if (path === `${trainingApi}/jobs` && request?.method === "POST") {
      postKeys.push(new Headers(request.headers).get("Idempotency-Key")!);
      const body = JSON.parse(String(request.body));
      expect(body).toHaveProperty("retry_of_job_id", job.job_id);
      expect(body.spec.dataset).toEqual(normalizedSpec.dataset);
      expect(body.spec).not.toHaveProperty("spec_digest");
      expect(body.spec).not.toHaveProperty("evaluation_policy");
      const jobId = retryId(postKeys.length);
      return json({ ...job, job_id: jobId, attempt_id: "attempt-new", retry_of_job_id: job.job_id,
        status_url: `${trainingApi}/jobs/${jobId}` }, 202);
    }
    return recipeRead(path) ?? json(empty);
  });
  try {
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.control("Configure a new job from this run")).toBeDefined());
    for (let index = 0; index < 2; index++) {
      if (!ui.control("Close retry configuration")) await ui.click(ui.control("Configure a new job from this run"));
      if (index === 0) {
        await selectProfile(ui);
        await ui.until(() => expect(ui.control("Use this dataset")).toBeDefined());
        await ui.click(ui.control("Use this dataset"));
        await ui.click(ui.byId("training-to-configure"));
      }
      await ui.click(ui.byId("training-to-review"));
      await ui.until(() => expect(ui.byId("training-preview")).toBeDefined());
      await ui.click(ui.control("Review and submit training"));
      await ui.click(ui.control("Submit training job"));
      await ui.until(() => expect(ui.control("Open admitted training job", "A")?.getAttribute("href")).toBe(`${jobsPath}/${retryId(index + 1)}`));
      expect(ui.control("Review and submit training")?.disabled).toBe(true);
      if (index === 0) await ui.click(ui.control("Configure a distinct experiment"));
    }
    expect(originReads).toBeGreaterThanOrEqual(3);
    expect(postKeys).toHaveLength(2);
    expect(new Set(postKeys).size).toBe(2);
  } finally { await ui.close(); }
});

it("keeps training succeeded on evaluation rejection and removes denied evaluation evidence", async () => {
  const binding = { binding_id: "binding-one", registered_name: "governed-model", model_version: "19", manifest_digest: digest };
  let bindingId = binding.binding_id;
  let evaluationDenied = false;
  const ui = await mount(jobPath, ["ml:model:read"], ["model-registry"], path => {
    if (path === jobApi) return json({ ...job, state: "SUCCEEDED", model_binding_id: "binding-one" });
    if (path === `${trainingApi}/jobs`) return json({ ...empty, items: [{
      ...job, state: "SUCCEEDED", spec_digest: stored.spec_digest, deadline: job.created_at + 1,
    }] });
    if (path.endsWith("/spec")) return json(stored);
    if (path.endsWith("/attempts")) return json([]);
    if (path.endsWith("/metrics")) return json({ job_id: job.job_id, attempt_id: job.attempt_id, status: "unknown", samples: [] });
    if (path.endsWith("/evaluation-results")) {
      if (evaluationDenied) return json({ code: "FORBIDDEN" }, 403);
      return json({ ...empty, items: [{
        model_binding_id: binding.binding_id, evaluation_id: "evaluation-one", manifest_digest: digest, dataset_digest: digest,
        report_digest: "c".repeat(64), decision: "REJECTED_BY_POLICY", evaluator_version: "eval-v1", policy_version: "policy-v1",
        metrics: { score: 2 }, created_at: job.created_at,
      }] });
    }
    if (path.endsWith("/bindings/binding-one")) return json({ ...binding, binding_id: bindingId });
    return json(empty);
  });
  try {
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.container.textContent).toContain("REJECTED_BY_POLICY"));
    expect(ui.byId("training-job-state")?.textContent).toContain("SUCCEEDED");
    expect(ui.byId("training-model-handoff")).toBeDefined();
    evaluationDenied = true;
    await ui.click(ui.control("Refresh evaluation evidence"));
    await ui.until(() => expect(ui.container.textContent).toContain("Access restricted"));
    expect(ui.container.textContent).not.toContain("REJECTED_BY_POLICY");
    expect(ui.byId("training-job-state")?.textContent).toContain("SUCCEEDED");
    let completeCopy!: () => void;
    const writeText = vi.fn(() => new Promise<void>(resolve => { completeCopy = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await ui.click(ui.byId("training-model-handoff-copy"));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(`manifest_digest=${binding.manifest_digest}`));
    await ui.setCapabilities([]);
    expect(ui.byId("training-model-handoff")).toBeUndefined();
    expect(ui.byId("training-job-state")?.textContent).toContain("SUCCEEDED");
    await act(async () => { completeCopy(); });
    await ui.setCapabilities(["model-registry"]);
    await ui.until(() => expect(ui.byId("training-model-handoff")).toBeDefined());
    expect(ui.byId("training-model-handoff-copy-status")?.textContent).toBe("");
    // Remount the protected job boundary and require fresh binding identity readback.
    bindingId = "other-binding";
    await ui.click(ui.control("All training jobs", "A"));
    await ui.until(() => expect(ui.control(job.job_id, "A")).toBeDefined());
    await ui.click(ui.control(job.job_id, "A"));
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.container.textContent).toContain("Invalid response"));
    expect(ui.byId("training-model-handoff")).toBeUndefined();
  } finally { await ui.close(); }
});

it("requires fresh authorized dataset readback for a pasted B3 handoff and rejects digest mismatch", async () => {
  let reads = 0;
  const ui = await mount(recipePath, ["ml:train"], ["training"], path => {
    if (path.endsWith("/versions/v1")) {
      reads += 1;
      return reads === 1 ? json(metadata) : json({ code: "FORBIDDEN" }, 403);
    }
    return recipeRead(path) ?? json(empty);
  });
  try {
    await ui.until(() => expect(ui.byId("training-dataset-handoff-input")).toBeDefined());
    const paste = async (sha: string) => {
      await act(async () => ui.setInputValue(ui.byId("training-dataset-handoff-input")!,
        `handoff_role=Training Workspace
kind=dataset_version dataset_id=dataset-demo version=v1 content_digest=${sha}`));
      await ui.click(ui.control("Read dataset reference"));
    };
    await paste("f".repeat(64));
    await ui.until(() => expect(ui.container.textContent).toContain("Invalid response"));
    expect(ui.control("Use this dataset")).toBeUndefined();
    await paste(digest);
    await ui.until(() => expect(ui.container.textContent).toContain("Access restricted"));
    expect(ui.byId("training-dataset-readback")).toBeUndefined();
    expect(ui.byId("training-preview")).toBeUndefined();
    expect(reads).toBe(2);
  } finally { await ui.close(); }
});

it("fences experiment-reference clipboard completion across reviewed spec and session changes", async () => {
  const pending: Array<{ resolve(): void; reject(error: Error): void }> = [];
  const writeText = vi.fn(() => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })));
  let spec = stored;
  const ui = await mount(jobPath, [], [], path => {
    if (path === jobApi) return json({ ...job, state: "SUCCEEDED" });
    if (path === jobApi + "/spec") return json(spec);
    if (path.endsWith("/attempts")) return json([]);
    if (path.endsWith("/metrics")) return json({ job_id: job.job_id, attempt_id: job.attempt_id, status: "unknown", samples: [] });
    return json(empty);
  });
  try {
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.control("Copy experiment reference")).toBeDefined());
    await ui.click(ui.control("Copy experiment reference"), 2);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(stored.spec_digest));
    await act(async () => pending[1]!.reject(new Error("fixture clipboard denied")));
    await act(async () => pending[0]!.resolve());
    expect(ui.byId("training-spec")?.textContent).toContain("Could not copy the experiment reference");
    expect(ui.byId("training-spec")?.textContent).not.toContain("Experiment reference copied");

    await ui.click(ui.control("Copy experiment reference"));
    spec = { ...stored, spec_digest: "e".repeat(64), retry_of_job_id: "another-job" };
    await act(async () => {
      await ui.runtime.queryCache.getSnapshot().client.invalidateQueries({
        predicate: query => query.queryKey.includes("training-job-spec"),
      });
    });
    await ui.until(() => expect(ui.byId("training-spec")?.textContent).toContain("for diagnosis"));
    await act(async () => pending[2]!.resolve());
    expect(ui.control("Copy experiment reference")).toBeUndefined();
    expect(ui.byId("training-spec")?.textContent).not.toContain("Experiment reference copied");

    spec = stored;
    await act(async () => {
      await ui.runtime.queryCache.getSnapshot().client.invalidateQueries({
        predicate: query => query.queryKey.includes("training-job-spec"),
      });
    });
    await ui.until(() => expect(ui.control("Copy experiment reference")).toBeDefined());
    await ui.click(ui.control("Copy experiment reference"));
    await act(async () => { await ui.runtime.sessionManager.logout(); });
    await act(async () => pending[3]!.resolve());
    expect(ui.byId("training-spec")).toBeUndefined();
    expect(ui.container.textContent).not.toContain("Experiment reference copied");
  } finally { await ui.close(); }
});

it("validates immutable handoff, compatibility and persisted evidence without inferring an outcome", () => {
  expect(parseDatasetHandoff(`handoff_role=Training Workspace\nkind=dataset_version dataset_id=dataset-demo version=v1 content_digest=${digest}`))
    .toEqual({ kind: "dataset_version", dataset_id: "dataset-demo", version: "v1", content_digest: digest });
  expect(parseDatasetHandoff("kind=dataset_version dataset_id=dataset-demo version=latest")).toBeNull();
  expect(datasetCompatibility(metadata, recipe)).toBe("compatible");
  expect(datasetCompatibility({ ...metadata, features: null }, recipe)).toBe("unknown");
  expect(datasetCompatibility({ ...metadata, features: ["sensor_b", "sensor_a"] }, recipe)).toBe("incompatible");
  const unknown = { job_id: job.job_id, attempt_id: job.attempt_id, status: "unknown", samples: [] } as const;
  expect(validTrainingMetrics({ ...unknown, samples: [] }, job.job_id, job.attempt_id)).toBe(true);
  const recorded = { ...unknown, status: "recorded", samples: [{ step: 0, values: { loss: Infinity } }] } as const;
  expect(validTrainingMetrics({ ...recorded, samples: [...recorded.samples] }, job.job_id, job.attempt_id)).toBe(false);
  const binding = { binding_id: "bind", registered_name: "model", model_version: "1", manifest_digest: digest };
  const record = {
    evaluation_id: "eval", model_binding_id: binding.binding_id, manifest_digest: digest, dataset_digest: digest,
    report_digest: digest, decision: "REJECTED_BY_POLICY", evaluator_version: "eval-v1", policy_version: "policy-v1",
    metrics: { score: 2 }, created_at: job.created_at,
  };
  expect(validTrainingEvaluation(record, binding, stored)).toBe(true);
  expect(validTrainingEvaluation({ ...record, dataset_digest: "f".repeat(64) }, binding, stored)).toBe(false);
});
