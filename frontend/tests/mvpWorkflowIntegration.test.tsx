import { StrictMode, act } from "react";
import { expect, it, vi } from "vitest";

import type { DatasetBuildRequest, DatasetBuilderDetail, DatasetMetadata, RawSnapshotMetadataResponse, TrainingRecipeDetail } from "../src/api/management/client";
import { App } from "../src/app/App";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { installReactStrictModeDom, TestElement, TestEvent, type TestNode } from "./helpers/reactStrictModeDom";
import { EBM_PAD_ORDER, EBM_SIGNAL_ORDER, makeSyntheticEbmEndpointDetail } from "./portalFixtures";

const origin = "http://127.0.0.1:8080";
const mgmt = "/mgmt/api/v1";
const gateway = "/gateway/api/v1";
const stamp = 1_700_000_000;
const sha = (digit: string) => digit.repeat(64);
const endpoint = "synthetic-ebm";
const principal = { tenant_id: "fixture", user_id: "operator", username: "operator", permissions: [
  "ml:ingestion:read", "ml:dataset:manage", "ml:train", "ml:model:read", "ml:model:approve", "ml:deploy", "ml:predict",
] };
const roles = ["fdc", "wafer"] as const;
const snapshots = roles.map((role, index): RawSnapshotMetadataResponse => ({
  snapshot_id: `snap-${role}`, job_id: `ingest-${role}`, source_id: `source-${role}`, source_version: "v1",
  source_configuration_digest: sha("a"), source_revision: "fixture-r1", manifest_digest: sha(index === 0 ? "b" : "c"),
  content_digest: sha("d"), schema_version: "raw-json-object-v1", data_format: "jsonl",
  size_bytes: 40, record_count: 4, created_at: stamp,
}));
const build: DatasetBuildRequest = {
  builder_id: "ebm-dataset-builder", builder_version: "1.0.0", dataset_id: "mvp-fixture", version: "v7",
  configuration: { recipe_id: "fixture", segment_id: 1, split_seed: 43, log1p: true },
  inputs: snapshots.map(({ snapshot_id, manifest_digest }, index) => ({ role: roles[index]!, snapshot_id, manifest_digest })),
};
const key = { type: "string", minLength: 1 };
const builder: DatasetBuilderDetail = {
  builder_id: build.builder_id, builder_version: build.builder_version,
  input_schema_version: "ebm-raw-input-v1", output_schema_version: "ebm-feature-snapshot-v1",
  feature_shape: [7, 4, 9, 31], input_roles: [...roles], max_input_snapshots: 32, max_input_bytes: 10000, max_input_records: 100,
  submit_example: build,
  request_schema: {
    type: "object", additionalProperties: false, required: Object.keys(build),
    properties: {
      builder_id: { type: "string", const: build.builder_id }, builder_version: { type: "string", const: build.builder_version },
      dataset_id: key, version: key,
      configuration: { type: "object", properties: { recipe_id: key, segment_id: { type: "integer", minimum: 1 } } },
      inputs: { type: "array", minItems: 2, items: { type: "object", required: ["role", "snapshot_id", "manifest_digest"],
        properties: { role: { type: "string", enum: roles }, snapshot_id: key, manifest_digest: { type: "string", pattern: "^[a-f0-9]{64}$" } } } },
    },
  },
};
const dataset: DatasetMetadata = {
  dataset_id: build.dataset_id, version: build.version, visibility: "tenant", content_digest: sha("e"), created_at: stamp,
  dataset_schema_version: builder.output_schema_version, feature_schema_version: "fdc_spectrogram_v1", feature_shape: builder.feature_shape,
  features: null, signal_order: [...EBM_SIGNAL_ORDER], pad_order: [...EBM_PAD_ORDER], feature_config: null,
  samples: { training: 4, validation: 2, test: 2 }, lineage_status: "recorded", builder: { id: build.builder_id, version: build.builder_version },
};
const datasetPath = `${mgmt}/datasets/${dataset.dataset_id}/versions/${dataset.version}`;
const buildJobs = `${mgmt}/datasets/build-jobs`;
const buildPath = `${buildJobs}/build-mvp`;
const buildJob = {
  job_id: "build-mvp", dataset_id: dataset.dataset_id, version: dataset.version, spec_digest: sha("f"),
  created_at: stamp, updated_at: stamp, deadline: stamp + 300, attempt_count: 1, error_code: null,
  status_url: buildPath, result_url: `${buildPath}/result`,
};
const receiptDigest = sha("1");

const training = {
  schema_version: "1", recipe: { id: "ebm_poc_replay_v1", version: "1.0.0" },
  dataset: { id: dataset.dataset_id, version: dataset.version },
  model: { architecture: "ebm_cnn_v1", config: { channels: [4], kernel_sizes: [[3, 3]], strides: [[1, 1]], features_per_pad: 4, dropout: 0.1 } },
  training: { epochs: 2, batch_size: 8, rank_group_size: 4, cdf_anchor_weight: 1 },
  resource_profile_id: "cpu-ebm-v1",
} satisfies TrainingRecipeDetail["submit_example"]["spec"];
const recipe: TrainingRecipeDetail = {
  recipe: training.recipe, architecture: training.model.architecture, input_schema_version: "fdc_spectrogram_v1",
  dataset_schema_version: builder.output_schema_version, feature_shape: builder.feature_shape, resource_profile_id: training.resource_profile_id,
  artifact_profile: "example", evaluator_version: "ebm-eval-v1", evaluation_policy: "policy-v1", dataset_requirements: "Exact EBM features",
  evaluation_policy_configurable: false, output_schema_version: "ebm-neural-output-v1",
  submit_example: { spec: training, retry_of_job_id: null },
  spec_schema: { type: "object", required: Object.keys(training), additionalProperties: false, properties: {
    schema_version: { type: "string", const: training.schema_version }, recipe: { type: "object", const: training.recipe },
    dataset: { type: "object", required: ["id", "version"], properties: { id: key, version: key } },
    model: { type: "object", required: ["architecture", "config"], properties: {
      architecture: { type: "string", const: training.model.architecture }, config: { type: "object" },
    } },
    training: { type: "object" }, resource_profile_id: { type: "string", const: training.resource_profile_id },
  } },
};
const trainingJobs = `${mgmt}/training/jobs`;
const trainingPath = `${trainingJobs}/train-mvp`;
const trainingJob = {
  job_id: "train-mvp", attempt_id: "attempt-mvp", revision: 1, created_at: stamp,
  failure: null, error_code: null, retry_of_job_id: null, status_url: trainingPath,
};
const model = { binding_id: "binding-mvp", registered_name: "fixture-ebm", model_version: "19", manifest_digest: sha("2") };
const bindingSummary = { ...model, binding_digest: sha("3") };
const bindings = `${mgmt}/model_registry/bindings`;
const bindingPath = `${bindings}/${model.binding_id}`;
const evaluation = {
  evaluation_id: "evaluation-mvp", model_binding_id: model.binding_id, manifest_digest: model.manifest_digest,
  dataset_digest: dataset.content_digest, policy_version: "policy-v1", evaluator_version: "ebm-eval-v1",
  decision: "APPROVED_BY_POLICY", metrics: { samples: 2 }, report_digest: sha("4"), created_at: stamp,
};
const approval = {
  approval_id: "approval-mvp", model_binding_id: model.binding_id, evaluation_id: evaluation.evaluation_id,
  binding_digest: bindingSummary.binding_digest, report_digest: evaluation.report_digest, environment: "staging", created_at: stamp,
};
const deploy = {
  deployment_id: "deployment-mvp", generation: 1, endpoint_id: endpoint, model_binding_id: model.binding_id, approval_id: approval.approval_id,
};
const replacement = { ...deploy, deployment_id: "deployment-mvp-next", generation: 2 };
const deployments = `${mgmt}/deployments`;
const route = {
  ...deploy, route_state: "active", route_revision: 1, readiness: "unknown", registered_name: model.registered_name,
  model_version: model.model_version, manifest_digest: model.manifest_digest, environment: approval.environment,
};
const predictionEndpoint = makeSyntheticEbmEndpointDetail({
  deployment_id: deploy.deployment_id, generation: deploy.generation, route_revision: route.route_revision,
  model_binding_id: model.binding_id, registered_model: model.registered_name, model_version: model.model_version,
  manifest_digest: model.manifest_digest,
});
const provenance = {
  endpoint_id: endpoint, deployment_id: deploy.deployment_id, generation: deploy.generation, registered_model: model.registered_name,
  model_version: model.model_version, manifest_digest: model.manifest_digest, input_schema_version: predictionEndpoint.input_schema_version,
  pod_uid: "", spec_digest: sha("5"),
};

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json", "X-Request-ID": "req-mvp-fixture" },
});
const page = (items: readonly unknown[]) => json({ items, limit: 25, offset: 0, next_offset: null });
const notFound = () => json({ detail: "Synthetic resource is not published." }, 404);

function workflowApi() {
  const reads: string[] = [];
  const writes: { path: string; body: unknown; key: string | null }[] = [];
  let approvalCreated = false;
  let admittedDeployment = false;
  let buildSubmitted = false;
  let trainingSubmitted = false;
  let datasetVersion = dataset.version;
  const fetchImpl: typeof fetch = async (input, init) => {
    const { pathname: path } = new URL(String(input), origin);
    if (init?.method === "POST" && !path.includes("/identity/")) {
      writes.push({ path, body: typeof init.body === "string" ? JSON.parse(init.body) : null, key: new Headers(init.headers).get("Idempotency-Key") });
      if (path === buildJobs) { buildSubmitted = true; return json({ ...buildJob, state: "QUEUED" }, 202); }
      if (path === trainingJobs) {
        trainingSubmitted = true;
        return json({ ...trainingJob, state: "QUEUED", phase: "PENDING", model_binding_id: null }, 202);
      }
      if (path === `${bindingPath}/approvals`) { approvalCreated = true; return json({ ...approval, tenant_id: principal.tenant_id, approver_id: principal.user_id }, 201); }
      if (path === deployments) {
        const accepted = admittedDeployment ? replacement : deploy;
        admittedDeployment = true;
        return json({ deployment_id: accepted.deployment_id, generation: accepted.generation, state: "REQUESTED" }, 202);
      }
      if (path === `${gateway}/prediction/predict`) return json({ request_id: "req-mvp-prediction", predictions: [], provenance });
      throw new Error(`Unexpected workflow mutation: ${path}`);
    }
    reads.push(path);
    if (path === `${mgmt}/ingestion/snapshots`) return page(snapshots);
    if (path.startsWith(`${mgmt}/ingestion/snapshots/`)) {
      const snapshot = snapshots.find(row => path.endsWith(`/${row.snapshot_id}`));
      return snapshot ? json(snapshot) : notFound();
    }
    if (path === `${mgmt}/datasets/builders`) return json([builder]);
    if (path === `${mgmt}/datasets/builders/${builder.builder_id}/versions/${builder.builder_version}`) return json(builder);
    if (path === buildPath && buildSubmitted) return json({ ...buildJob, state: "SUCCEEDED" });
    if (path === `${buildPath}/result` && buildSubmitted) return json({
      job_id: buildJob.job_id, dataset_id: dataset.dataset_id, version: dataset.version,
      content_digest: dataset.content_digest, receipt_digest: receiptDigest, dataset_url: datasetPath,
    });
    if (path === datasetPath && buildSubmitted) return json({ ...dataset, version: datasetVersion });
    if (path === `${mgmt}/datasets`) return page([{ dataset_id: dataset.dataset_id, version_count: 1, last_published_at: stamp }]);
    if (path === `${datasetPath}/lineage`) return json({
      dataset_id: dataset.dataset_id, version: dataset.version, content_digest: dataset.content_digest,
      status: "complete", reason: null, receipt_digest: receiptDigest, receipt: {
        receipt_version: "ebm-dataset-build-receipt-v1", tenant_id: principal.tenant_id, builder: dataset.builder,
        dataset: { ...training.dataset, content_digest: dataset.content_digest },
        configuration: { ...build.configuration, raw_input_schema: "ebm-raw-input-v1",
          alignment_policy: "common_interval_utc_1hz_linear_no_extrapolation_v1", split_policy: "sha256_lot_approximately_60_20_20_v1",
          feature_version: dataset.feature_schema_version },
        inputs: snapshots.map((snapshot, index) => ({ ...snapshot, role: roles[index] })),
      },
    });
    if (path === `${mgmt}/training/recipes` || path === `${mgmt}/training/recipes/${training.recipe.id}/versions/${training.recipe.version}`) {
      return json(path.endsWith("/recipes") ? [recipe] : recipe);
    }
    if (path === `${mgmt}/training/resource-profiles`) return json([{ resource_profile_id: training.resource_profile_id, device: "cpu", recipes: [training.recipe] }]);
    if (path === trainingPath && trainingSubmitted) return json({ ...trainingJob, state: "SUCCEEDED", phase: "COMPLETED", model_binding_id: model.binding_id });
    if (path === `${trainingPath}/spec` && trainingSubmitted) return json({
      ...training, job_id: trainingJob.job_id, spec_digest: sha("5"), dataset: { ...training.dataset, content_digest: dataset.content_digest },
      evaluation_policy: recipe.evaluation_policy, feature_schema_version: dataset.feature_schema_version, output_contract_version: "example", retry_of_job_id: null,
    });
    if (path === `${trainingPath}/attempts`) return json([]);
    if (path === `${trainingPath}/metrics`) return json({ job_id: trainingJob.job_id, attempt_id: trainingJob.attempt_id, status: "unknown", samples: [] });
    if (path === bindings) return page([bindingSummary]);
    if (path === bindingPath && trainingSubmitted) return json({ ...model, run_id: "run-mvp", artifact_profile: "example" });
    if (path === `${bindingPath}/evaluation-results`) return page([evaluation]);
    if (path === `${bindingPath}/approvals`) return page(approvalCreated ? [approval] : []);
    if (path === `${bindingPath}/lineage`) return json({
      binding_id: model.binding_id, manifest_digest: model.manifest_digest, run_id: "run-mvp", status: "complete",
      dataset: { ...training.dataset, content_digest: dataset.content_digest }, training: {
        job_id: trainingJob.job_id, attempt_id: trainingJob.attempt_id, attempt_number: 1, spec_digest: sha("5"),
        recipe_id: training.recipe.id, recipe_version: training.recipe.version,
      },
    });
    if (path === `${deployments}/${deploy.deployment_id}` && admittedDeployment) return json({ ...deploy, state: "ACTIVE", observed_state: "ACTIVE", desired_state: "ACTIVE" });
    if (path === `${deployments}/${replacement.deployment_id}`) return json({ ...replacement, state: "REQUESTED", observed_state: "REQUESTED", desired_state: "ACTIVE" });
    if (path === `${deployments}/endpoints/${endpoint}` && admittedDeployment) return json(route);
    if (path === `${deployments}/endpoints/${endpoint}/history` && admittedDeployment) return page([{
      ...route, state: "ACTIVE", routed: true, resources_released: false, expected_route_revision: 0, spec_digest: provenance.spec_digest,
    }]);
    if (path === `${gateway}/prediction/endpoints/${endpoint}` && admittedDeployment) return json(predictionEndpoint);
    return notFound();
  };
  return { fetchImpl, reads, writes, returnDatasetVersion: (version: string) => { datasetVersion = version; } };
}

const identity = {
  login_url: `${mgmt}/identity/login`, logout_url: `${mgmt}/identity/logout`, me_url: `${mgmt}/identity/me`,
};
const managementInfo = {
  service: "management" as const, swagger_url: "/mgmt/docs", redoc_url: "/mgmt/redoc", openapi_url: "/mgmt/openapi.json",
  capabilities_url: `${mgmt}/platform/capabilities`, identity, sign_in: `POST ${identity.login_url}`,
};
const publishedCapabilities = [
  ["snapshot-read", "/ingestion/snapshots"], ["dataset-build", "/datasets/builders"], ["dataset-read", "/datasets"],
  ["training", "/training/recipes"], ["model-registry", "/model_registry/bindings"],
  ["deployment-submit", "/deployments", "POST"], ["deployment-read", "/deployments"],
];

function find(node: TestNode, predicate: (candidate: TestElement) => boolean): TestElement | undefined {
  if (node instanceof TestElement && predicate(node)) return node;
  for (const child of node.childNodes) {
    const match = find(child, predicate);
    if (match) return match;
  }
}

async function mount(initialPath: string, api: ReturnType<typeof workflowApi>, grants = principal.permissions) {
  const dom = installReactStrictModeDom();
  const copied: string[] = [];
  vi.stubGlobal("location", new URL(initialPath, origin));
  vi.stubGlobal("navigator", { userAgent: "synthetic-browser", clipboard: { writeText: async (text: string) => { copied.push(text); } } });
  const runtime = createFrontendRuntime({ origin, fetchImpl: (input, init) => {
    const { pathname } = new URL(String(input), origin);
    if (pathname === `${mgmt}/platform/info`) return Promise.resolve(json(managementInfo));
    if (pathname === `${gateway}/platform/info`) return Promise.resolve(json({
      service: "prediction-gateway", swagger_url: "/gateway/docs", redoc_url: "/gateway/redoc",
      openapi_url: "/gateway/openapi.json", capabilities_url: `${gateway}/platform/capabilities`, identity,
    }));
    if (pathname === `${mgmt}/platform/capabilities`) return Promise.resolve(json({ items: publishedCapabilities.map(([id, suffix, method]) =>
      ({ id, url: mgmt + suffix, description: id, method: method ?? "GET" })) }));
    if (pathname === `${gateway}/platform/capabilities`) return Promise.resolve(json({ items: [
      { id: "prediction-discovery", url: `${gateway}/prediction/endpoints`, description: "Discovery", method: "GET" },
      { id: "prediction", url: `${gateway}/prediction/predict`, description: "Inference", method: "POST" },
    ] }));
    if (pathname.endsWith("/health/live")) return Promise.resolve(json({ status: "ok" }));
    if (pathname === identity.login_url) return Promise.resolve(json({ access_token: "synthetic-mvp", token_type: "bearer", expires_in: 3600 }));
    if (pathname === identity.me_url) return Promise.resolve(json({ ...principal, permissions: grants }));
    return api.fetchImpl(input, init);
  } });
  runtime.sessionManager.applyIdentityDiscovery(managementInfo, null);
  await runtime.sessionManager.login({ tenant_id: principal.tenant_id, username: principal.username, password: "synthetic" });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container as unknown as HTMLElement);
  await act(async () => root.render(<StrictMode><App runtime={runtime} initialPath={initialPath} /></StrictMode>));
  const id = (name: string) => find(dom.container, el => el.getAttribute("data-testid") === name);
  const label = (name: string, tag = "BUTTON") => find(dom.container, el => el.tagName === tag && el.textContent.trim() === name);
  const until = (assert: () => void) => vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)); });
    assert();
  });
  async function click(name: string, get: () => TestElement | undefined) {
    await until(() => expect(!!get() && !get()!.disabled, `${name}: ${dom.container.textContent.slice(-2400)}`).toBe(true));
    await act(async () => {
      get()!.dispatchEvent(Object.assign(new TestEvent("click", { bubbles: true }), { button: 0 }));
      await new Promise(resolve => setTimeout(resolve, 1));
    });
  }
  async function field(get: () => TestElement | undefined, value: string) {
    await until(() => expect(!!get()).toBe(true));
    await act(async () => {
      const el = get()!;
      if (el.tagName === "SELECT") {
        el.value = value;
        el.dispatchEvent(new TestEvent("change", { bubbles: true }));
      } else if (el.tagName === "INPUT") {
        // The lightweight DOM does not expose React's native controlled input event plugin.
        const key = Object.keys(el).find(name => name.startsWith("__reactProps$"))!;
        const props = (el as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[key]!;
        props.onChange({ target: { value } });
      } else dom.setInputValue(el, value);
    });
  }
  return { ...dom, runtime, copied, id, label, until, click, field,
    button: (name: string) => click(name, () => label(name)),
    link: (name: string) => click(name, () => label(name, "A")),
    tap: (name: string) => click(name, () => id(name)),
    form: async (get: () => TestElement | undefined) => {
      await until(() => expect(!!get()).toBe(true));
      const form = get()!;
      const propsKey = Object.keys(form).find(key => key.startsWith("__reactProps$"))!;
      const props = (form as unknown as Record<string, { onSubmit(e: { preventDefault(): void }): void }>)[propsKey]!;
      await act(async () => props.onSubmit({ preventDefault() {} }));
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

it("carries published snapshot, dataset, binding, approval and deployment identities through one mounted MVP workflow", async () => {
  const api = workflowApi();
  const grants = [...principal.permissions];
  const ui = await mount(`/studio/snapshots/${snapshots[0]!.snapshot_id}`, api, grants);
  const countReads = (path: string) => api.reads.filter(read => read === path).length;
  const checkWrites = (...paths: string[]) => expect(api.writes.map(write => write.path)).toEqual(paths);
  try {
    const snapshotTexts: string[] = [];
    for (const [index, snapshot] of snapshots.entries()) {
      if (index) {
        await ui.tap("nav-link-studio-snapshots");
        await ui.link(snapshot.snapshot_id);
      }
      await ui.until(() => expect(ui.id("snapshot-handoff-json")?.textContent).toContain(snapshot.manifest_digest));
      expect(ui.container.textContent).toContain(snapshot.source_id);
      expect(ui.container.textContent).toContain(snapshot.source_version);
      expect(ui.container.textContent).toContain(snapshot.source_revision);
      expect(countReads(`${mgmt}/ingestion/snapshots/${snapshot.snapshot_id}`)).toBeGreaterThan(0);
      snapshotTexts.push(ui.id("snapshot-handoff-json")!.textContent);
    }
    await ui.link("Open dataset builders");
    await ui.tap(`configure-builder-${builder.builder_id}-${builder.builder_version}`);
    const input = (index: number, reference: string) => ({
      ...JSON.parse(reference), role: roles[index],
    });
    const assign = async (index: number, reference: string) => {
      await ui.field(() => ui.id("build-input-role"), roles[index]!);
      await ui.field(() => ui.id("build-input-reference"), reference);
      await ui.button("Assign pasted reference");
    };
    await assign(0, snapshotTexts[0]!.replace(snapshots[0]!.manifest_digest, sha("0")));
    await assign(1, snapshotTexts[1]!);
    await ui.button("Verify selected inputs");
    await ui.until(() => expect(ui.container.textContent).toContain("Snapshot identity or manifest digest did not match the pinned reference"));
    expect(ui.id("dataset-build-to-configure")?.disabled).toBe(true);
    await ui.button(`Remove ${snapshots[0]!.snapshot_id}`);
    await assign(0, snapshotTexts[0]!.replace(snapshots[0]!.snapshot_id, "not-published"));
    await ui.button("Verify selected inputs");
    await ui.until(() => expect(ui.container.textContent).toContain("Snapshot readback failed"));
    expect(ui.id("dataset-build-to-configure")?.disabled).toBe(true);

    const snapshotReads = snapshots.map(snapshot => countReads(`${mgmt}/ingestion/snapshots/${snapshot.snapshot_id}`));
    await assign(0, snapshotTexts[0]!);
    await assign(1, snapshotTexts[1]!);
    await ui.button("Verify selected inputs");
    await ui.until(() => expect(!!ui.id("build-verified-inputs")).toBe(true));
    snapshots.forEach((snapshot, index) => expect(countReads(`${mgmt}/ingestion/snapshots/${snapshot.snapshot_id}`)).toBeGreaterThan(snapshotReads[index]!));
    await ui.tap("dataset-build-to-configure");
    await ui.tap("dataset-build-config-mode-json");
    const draft = JSON.stringify({ ...build, inputs: snapshotTexts.map((text, index) => input(index, text)) });
    await ui.field(() => ui.id("dataset-build-config-raw-json-input"), draft);
    await ui.tap("dataset-build-to-review");
    await ui.button("Review and submit build");
    checkWrites();
    await ui.tap("confirm-dialog-confirm");
    await ui.link("Open admitted build job");
    expect(api.writes[0]).toMatchObject({ path: buildJobs, body: build, key: expect.any(String) });
    expect(countReads(`${buildPath}/result`)).toBe(0);
    await ui.button("Start observing");
    await ui.until(() => expect(ui.id("dataset-receipt-digest")?.textContent).toBe(receiptDigest));
    await ui.tap("training-dataset-handoff-copy");
    expect(ui.copied.at(-1)).toContain(`dataset_id=${dataset.dataset_id} version=${dataset.version} content_digest=${dataset.content_digest}`);
    await ui.tap("training-dataset-handoff-link");
    checkWrites(buildJobs);

    await ui.tap(`configure-training-${training.recipe.id}-${training.recipe.version}`);
    await ui.field(() => find(ui.container, el => el.tagName === "SELECT" && el.textContent.includes("Select resource profile")), training.resource_profile_id);
    await ui.field(() => ui.id("training-dataset-handoff-input"), ui.copied.at(-1)!);
    api.returnDatasetVersion("v8");
    await ui.button("Read dataset reference");
    await ui.until(() => expect(ui.container.textContent).toContain("Invalid response"));
    expect(ui.label("Use this dataset")).toBeUndefined();
    api.returnDatasetVersion(dataset.version);
    await ui.button("Read dataset reference");
    await ui.until(() => expect(ui.id("training-dataset-readback")?.textContent).toContain(dataset.content_digest));
    await ui.button("Use this dataset");
    await ui.tap("training-to-configure");
    await ui.tap("training-to-review");
    const recipeDraft = await (async () => {
      await ui.until(() => expect(!!ui.id("training-preview")).toBe(true));
      return JSON.parse(ui.id("training-preview")!.textContent);
    })();
    expect(recipeDraft.spec.dataset).toEqual(training.dataset);
    expect(recipeDraft.spec.recipe).toEqual(training.recipe);
    await ui.button("Review and submit training");
    checkWrites(buildJobs);
    await ui.tap("confirm-dialog-confirm");
    await ui.link("Open admitted training job");
    expect(api.writes[1]).toMatchObject({ path: trainingJobs, body: { spec: { dataset: training.dataset, recipe: training.recipe } }, key: expect.any(String) });
    await ui.button("Start observing");
    await ui.tap("training-model-handoff-copy");
    const bindingText = ui.copied.at(-1)!;
    expect(bindingText).toContain(`binding_id=${model.binding_id} registered_name=${model.registered_name} model_version=${model.model_version} manifest_digest=${model.manifest_digest}`);
    const bindingReads = countReads(bindingPath);
    await ui.tap("nav-link-studio-models");
    await ui.field(() => ui.id("model-handoff-textarea"), bindingText);
    await ui.form(() => find(ui.id("b4-handoff-intake")!, el => el.tagName === "FORM"));
    await ui.tap("model-handoff-open-link");
    expect(countReads(bindingPath)).toBeGreaterThan(bindingReads);
    checkWrites(buildJobs, trainingJobs);

    await ui.tap(`select-evaluation-${evaluation.evaluation_id}`);
    await ui.field(() => ui.id("approval-environment-select"), approval.environment);
    await ui.tap("approval-review-button");
    checkWrites(buildJobs, trainingJobs);
    await ui.tap("confirm-dialog-confirm");
    await ui.tap(`select-approval-${approval.approval_id}`);
    expect(api.writes[2]).toMatchObject({ path: `${bindingPath}/approvals`, body: {
      evaluation_id: evaluation.evaluation_id, environment: approval.environment,
    }, key: null });
    await ui.tap("model-deployment-handoff-copy");
    const governanceText = ui.copied.at(-1)!;
    for (const evidence of [model.binding_id, model.manifest_digest, approval.binding_digest, evaluation.evaluation_id,
      evaluation.report_digest, approval.approval_id, "environment=staging"]) expect(governanceText).toContain(evidence);
    const beforeDeploy = [bindingPath, `${bindingPath}/evaluation-results`, `${bindingPath}/approvals`, `${bindingPath}/lineage`].map(countReads);
    await ui.tap("model-deployment-handoff-link");
    grants.splice(grants.indexOf("ml:model:read"), 1);
    await act(async () => { await ui.runtime.sessionManager.refreshPrincipal(); });
    await ui.until(() => expect(ui.container.textContent).toContain("Reviewed rollout requires model-registry read access"));
    expect(ui.label("Read governance evidence")).toBeUndefined();
    expect(countReads(bindingPath)).toBe(beforeDeploy[0]);
    checkWrites(buildJobs, trainingJobs, `${bindingPath}/approvals`);
    grants.push("ml:model:read");
    await act(async () => { await ui.runtime.sessionManager.refreshPrincipal(); });
    await ui.field(() => find(ui.container, el => el.getAttribute("id") === "deployment-handoff"), governanceText);
    await ui.button("Read governance evidence");
    await ui.until(() => expect(!!ui.id("rollout-governance-verified")).toBe(true));
    [bindingPath, `${bindingPath}/evaluation-results`, `${bindingPath}/approvals`, `${bindingPath}/lineage`].forEach((path, i) =>
      expect(countReads(path)).toBeGreaterThan(beforeDeploy[i]!));
    await ui.tap("rollout-to-endpoint");
    const endpointForm = () => ui.id("rollout-endpoint-form");
    await ui.field(() => find(endpointForm()!, el => el.tagName === "INPUT"), endpoint);
    await ui.form(endpointForm);
    await ui.tap("rollout-to-review");
    await ui.button("Review rollout");
    checkWrites(buildJobs, trainingJobs, `${bindingPath}/approvals`);
    await ui.tap("confirm-dialog-confirm");
    await ui.link("Observe admitted generation");
    expect(api.writes[3]).toMatchObject({ path: deployments, body: {
      endpoint_id: endpoint, model_binding_id: model.binding_id, approval_id: approval.approval_id,
    }, key: null });
    const discovery = `${gateway}/prediction/endpoints/${endpoint}`;
    await ui.until(() => expect(ui.id("deployment-gateway-verification")?.textContent).toContain("runtime readiness unknown"));
    const gatewayReads = countReads(discovery);
    await ui.tap("deployment-portal-handoff-link");
    await ui.until(() => expect(ui.id("deployment-discovery-comparison")?.textContent).toContain(`${deploy.deployment_id}, generation ${deploy.generation}`));
    expect(countReads(discovery)).toBeGreaterThan(gatewayReads);
    await ui.tap("portal-tab-contract");
    await ui.until(() => expect(ui.id("contract-raw-input-schema")).toBeDefined());
    expect(ui.id("portal-open-playground-cta")).toBeUndefined();
    await ui.tap("portal-tab-playground");
    checkWrites(buildJobs, trainingJobs, `${bindingPath}/approvals`, deployments);
    await ui.tap("submit-prediction-button");
    await ui.until(() => expect(ui.id("deployment-prediction-comparison")?.textContent).toContain("Matches the reviewed deployment"));
    expect(ui.id("provenance-model")?.textContent).toContain(`${model.registered_name}@${model.model_version}`);
    expect(ui.id("provenance-deployment")?.textContent).toContain(deploy.deployment_id);
    checkWrites(buildJobs, trainingJobs, `${bindingPath}/approvals`, deployments, `${gateway}/prediction/predict`);

    // The same authorized endpoint now has an assignment. Reviewing a replacement
    // must show that generation, and its 202 must identify a different generation.
    await ui.tap("workspace-tab-studio");
    await ui.tap("nav-link-studio-deployments");
    await ui.link("New rollout");
    await ui.field(() => find(ui.container, el => el.getAttribute("id") === "deployment-handoff"), governanceText);
    await ui.button("Read governance evidence");
    await ui.tap("rollout-to-endpoint");
    await ui.field(() => find(endpointForm()!, el => el.tagName === "INPUT"), endpoint);
    await ui.form(endpointForm);
    await ui.tap("rollout-to-review");
    await ui.button("Review rollout");
    expect(ui.id("deployment-route-assignment")?.textContent).toContain(deploy.deployment_id);
    checkWrites(buildJobs, trainingJobs, `${bindingPath}/approvals`, deployments, `${gateway}/prediction/predict`);
    await ui.tap("confirm-dialog-confirm");
    await ui.until(() => expect(ui.id("deployment-admitted")?.textContent).toContain("generation 2. Exact identity readback matched"));
    expect(api.writes.at(-1)).toEqual(api.writes[3]);
    expect(countReads(`${deployments}/${replacement.deployment_id}`)).toBeGreaterThan(0);
  } finally { await ui.close(); }
});

it("requires current snapshot permission when discovery still advertises access", async () => {
  const api = workflowApi();
  const snapshot = snapshots[0]!;
  const target = `${mgmt}/ingestion/snapshots/${snapshot.snapshot_id}`;
  const grants = ["ml:predict"];
  const ui = await mount(`/studio/snapshots/${snapshot.snapshot_id}`, api, grants);
  try {
    await ui.until(() => expect(ui.container.textContent).toContain("Route Restricted"));
    expect(api.reads).not.toContain(target);
    expect(ui.id("snapshot-handoff-json")).toBeUndefined();

    grants.push("ml:ingestion:read");
    await act(async () => { await ui.runtime.sessionManager.refreshPrincipal(); });
    await ui.until(() => expect(ui.id("snapshot-handoff-json")?.textContent).toContain(snapshot.manifest_digest));
    const before = api.reads.filter(path => path === target).length;

    grants.pop();
    await act(async () => { await ui.runtime.sessionManager.refreshPrincipal(); });
    await ui.until(() => expect(ui.container.textContent).toContain("Route Restricted"));
    expect(ui.id("snapshot-handoff-json")).toBeUndefined();
    expect(api.reads.filter(path => path === target)).toHaveLength(before);
    expect(api.writes).toHaveLength(0);
  } finally { await ui.close(); }
});
