import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Browser, type Locator, type Page, type Response } from "@playwright/test";

import type {
  DatasetBuildJob, DatasetBuildResult, DatasetLineage, DatasetMetadata, DeploymentAccepted,
  DeploymentRecord, IngestionJobMetadataResponse, ManagementEndpoint,
  ModelApprovalResponse, RawSnapshotMetadataResponse, TrainingBinding, TrainingEvaluation,
  TrainingJobDetailResponse, TrainingJobSpec, TrainingMetrics, TrainingSubmission,
} from "../src/api/management/client";
import type { EndpointDetail, GatewayPredictionResult } from "../src/api/prediction/client";

const mgmt = "/mgmt/api/v1";
const gateway = "/gateway/api/v1";
const registry = mgmt + "/model_registry/bindings";
const deployments = mgmt + "/deployments";
const recipe = { id: "ebm_poc_replay_v1", version: "1.0.0" } as const;
const profile = "cpu-ebm-v1";
const builder = { id: "ebm-dataset-builder", version: "1.0.0" };
const configuration = { recipe_id: "recipe-a", segment_id: 1, split_seed: 17, log1p: true };
const digest = /^[a-f0-9]{64}$/;
const identity = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

type Account = { tenant: string; user: string; password: string; actor: string; permissions: string[] };
type Source = { role: "fdc" | "wafer"; id: string; version: string; configuration_digest: string; content_digest: string; records: number };
type Setup = {
  directory: string; endpoint: string; dataset: string; policy: string;
  accounts: Record<"producer" | "reviewer" | "deployer" | "predictor" | "foreign", Account>;
  sources: [Source, Source];
};
type Value = string | number | boolean;
type Evidence = Record<string, Value>;
type Capture = (stage: string, details?: Evidence, response?: Response) => Promise<void>;

async function setup(): Promise<Setup> {
  const fixture = process.env["C3_BROWSER_FIXTURE"];
  if (!fixture) throw new Error("C3_BROWSER_FIXTURE is required. Use the disposable C3 runner.");
  const value: Setup = JSON.parse(await readFile(fixture, "utf8"));
  for (const role of ["producer", "reviewer", "deployer", "predictor", "foreign"] as const) {
    const account = value.accounts?.[role];
    if (!account?.tenant || !account.user || !account.password || !account.actor || !account.permissions?.length) {
      throw new Error(`Missing mandatory C3 account for ${role}`);
    }
  }
  if (!value.directory || !value.endpoint || !value.dataset || !value.policy ||
      value.sources?.length !== 2 || value.sources[0]?.role !== "fdc" || value.sources[1]?.role !== "wafer" ||
      value.sources.some(source => !identity.test(source.id) || !identity.test(source.version) ||
        !digest.test(source.configuration_digest) || !digest.test(source.content_digest))) {
    throw new Error("Missing or invalid C3 source or runtime enrollment");
  }
  return value;
}

function observe(page: Page, method: string, path: string | RegExp, timeout = 25_000) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === new URL(page.url()).origin && response.request().method() === method &&
      (typeof path === "string" ? url.pathname === path : path.test(url.pathname));
  }, { timeout });
}

async function actOn(page: Page, method: string, path: string | RegExp, action: () => Promise<void>, status = 200) {
  const [response] = await Promise.all([observe(page, method, path), action()]);
  expect(response.status(), `${method} status`).toBe(status);
  return response;
}

async function signIn(browser: Browser, account: Account, path: string) {
  const context = await browser.newContext({ baseURL: process.env["PLAYWRIGHT_BASE_URL"] ?? "http://127.0.0.1:18080", permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  await page.goto(path);
  await page.getByTestId("tenant-input").fill(account.tenant);
  await page.getByTestId("username-input").fill(account.user);
  await page.getByTestId("password-input").fill(account.password);
  const [principal, management, prediction] = await Promise.all([
    observe(page, "GET", mgmt + "/identity/me"),
    observe(page, "GET", mgmt + "/platform/capabilities"),
    observe(page, "GET", gateway + "/platform/capabilities"),
    page.getByTestId("sign-in-button").click(),
  ]);
  expect(principal.status()).toBe(200);
  expect(await principal.json()).toMatchObject({
    tenant_id: account.tenant, username: account.user, user_id: account.actor, permissions: account.permissions,
  });
  for (const capabilityResponse of [management, prediction]) expect(capabilityResponse.status()).toBe(200);
  return { page, context };
}

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function link(page: Page, name: string) {
  return page.getByRole("link", { name, exact: true });
}

async function copy(page: Page, id: string) {
  await page.getByTestId(id).click();
  await expect(page.getByTestId(id)).toHaveText("Copied Handoff Reference");
  return page.evaluate(() => navigator.clipboard.readText());
}

async function observeState(
  page: Page, state: Locator, success: string, budget: number,
) {
  const start = button(page, "Start observing");
  const resume = button(page, "Resume observation");
  if (await start.isVisible()) {
    await start.click();
  }
  let resumes = 0;
  let last: string | undefined;
  await expect.poll(async () => {
    last = (await state.allTextContents())[0]?.trim();
    if (last && [success, "FAILED", "CANCELLED", "RETIRED"].includes(last)) return true;
    if (resumes < 3 && await resume.isVisible()) {
      resumes += 1;
      await resume.click();
    }
    return false;
  }, { timeout: budget, intervals: [400, 1000, 2000] }).toBe(true);
  expect(last, "Authoritative terminal state").toBe(success);
}

async function ingest(page: Page, source: Source, capture: Capture) {
  const jobs = mgmt + "/ingestion/jobs";
  await capture("sources");
  await page.getByTestId(`select-source-${source.id}-${source.version}`).click();
  await expect(page.getByTestId("inspect-source-id")).toHaveText(source.id);
  await expect(page.getByTestId("inspect-source-version")).toHaveText(source.version);
  if (source.role === "wafer") await capture("sources", {});
  await capture(`ingestion-${source.role}`);
  await expect(page.getByTestId("ingestion-step-configure")).toBeVisible();
  await page.getByTestId("ingestion-wizard-next").click();
  await expect(page.getByTestId("ingestion-step-review")).toBeVisible();
  await expect(page.getByTestId("ingestion-request-preview")).toBeVisible();
  await page.getByTestId("ingestion-wizard-next").click();
  await expect(page.getByTestId("ingestion-step-submit")).toBeVisible();
  const accepted = await actOn(page, "POST", jobs, () => page.getByTestId("ingestion-submit-button").click(), 202);
  const request = { source_id: source.id, source_version: source.version };
  expect(accepted.request().postDataJSON()).toMatchObject(request);
  expect(accepted.request().headers()["idempotency-key"]).toBeTruthy();
  const job: IngestionJobMetadataResponse = await accepted.json();
  expect(job.job_id).toMatch(identity);
  await capture(`ingestion-${source.role}`, { job_id: job.job_id, ...request }, accepted);
  await capture(`snapshot-${source.role}`);
  const [result] = await Promise.all([
    observe(page, "GET", `${jobs}/${job.job_id}/result`, 95_000),
    (async () => {
      await page.getByTestId("admitted-inspect-job-link").click();
      await expect(page.getByTestId("job-detail-terminality-badge")).toBeVisible();
      const start = page.getByTestId("ingestion-start-observing");
      if (await start.isVisible()) await start.click();
      await expect(page.getByTestId("job-detail-state-badge")).toContainText("PUBLISHED", { timeout: 90_000 });
    })(),
  ]);
  expect(result.status()).toBe(200);
  const published: RawSnapshotMetadataResponse = await result.json();
  expect(published).toMatchObject({
    ...request, job_id: job.job_id, source_configuration_digest: source.configuration_digest,
    content_digest: source.content_digest, record_count: source.records,
  });
  expect(published.manifest_digest).toMatch(digest);
  expect(published.snapshot_id).toMatch(identity);
  const detail = await actOn(page, "GET", `${mgmt}/ingestion/snapshots/${published.snapshot_id}`,
    () => page.getByTestId("job-result-open-snapshot-link").click());
  expect(await detail.json()).toEqual(published);
  const reference = await page.getByTestId("snapshot-handoff-json").innerText();
  expect(JSON.parse(reference)).toMatchObject({ snapshot_id: published.snapshot_id, manifest_digest: published.manifest_digest });
  await capture(`snapshot-${source.role}`, {
    ...request, snapshot_id: published.snapshot_id, job_id: job.job_id,
    source_configuration_digest: source.configuration_digest, manifest_digest: published.manifest_digest,
    content_digest: published.content_digest, record_count: published.record_count,
  }, detail);
  return { published, reference };
}

async function build(page: Page, settings: Setup, sources: Awaited<ReturnType<typeof ingest>>[], capture: Capture) {
  const path = mgmt + "/datasets/build-jobs";
  const datasetPath = `${mgmt}/datasets/${settings.dataset}/versions/v1`;
  const inputs = sources.map(({ published }, i) => ({
    role: settings.sources[i]!.role, snapshot_id: published.snapshot_id, manifest_digest: published.manifest_digest,
  }));
  await capture("builder");
  await page.getByRole("link", { name: "Open dataset builders", exact: true }).click();
  await page.getByTestId(`configure-builder-${builder.id}-${builder.version}`).click();
  await expect(page.getByLabel("Input role")).toBeVisible();
  await capture("builder", {});
  await capture("invalid-snapshot");
  async function assign(role: string, reference: string) {
    await page.getByLabel("Input role").selectOption(role);
    await page.getByLabel("Paste snapshot reference").fill(reference);
    await button(page, "Assign pasted reference").click();
  }
  const source = sources[0]!;
  await assign("fdc", source.reference.replace(source.published.manifest_digest, "0".repeat(64)));
  await assign("wafer", sources[1]!.reference);
  await button(page, "Verify selected inputs").click();
  await expect(page.getByText("Snapshot identity or manifest digest did not match the pinned reference.")).toBeVisible();
  await expect(page.getByTestId("dataset-build-to-configure")).toBeDisabled();
  await capture("invalid-snapshot", { ui_blocked: true });
  await capture("build-inputs");
  for (const input of inputs) await button(page, `Remove ${input.snapshot_id}`).click();
  await assign("fdc", source.reference);
  await assign("wafer", sources[1]!.reference);
  await button(page, "Verify selected inputs").click();
  await expect(page.getByTestId("build-verified-inputs")).toBeVisible();
  await page.getByTestId("dataset-build-to-configure").click();
  await page.getByTestId("field-dataset_id").fill(settings.dataset);
  await page.getByTestId("field-version").fill("v1");
  await page.getByTestId("field-configuration.recipe_id").fill(configuration.recipe_id);
  await page.getByTestId("field-configuration.segment_id").fill(String(configuration.segment_id));
  await page.getByTestId("field-configuration.split_seed").fill(String(configuration.split_seed));
  await page.getByTestId("dataset-build-to-review").click();
  await page.getByText("Exact build request JSON", { exact: true }).click();
  const preview = JSON.parse(await page.getByTestId("dataset-build-preview").innerText());
  expect(preview).toMatchObject({
    builder_id: builder.id, builder_version: builder.version, dataset_id: settings.dataset, version: "v1",
    configuration, inputs,
  });
  await capture("build-inputs", {});
  await capture("build");
  await button(page, "Review and submit build").click();
  const accepted = await actOn(page, "POST", path, () => button(page, "Submit build job").click(), 202);
  expect(accepted.request().postDataJSON()).toEqual(preview);
  expect(accepted.request().headers()["idempotency-key"]).toBeTruthy();
  const job: DatasetBuildJob = await accepted.json();
  expect(job.job_id).toMatch(identity);
  await capture("build", { job_id: job.job_id, dataset_id: settings.dataset, builder_id: builder.id, version: "v1" }, accepted);
  await capture("build-complete");
  const operations = new Map([
    [`${path}/${job.job_id}`, "build_status"],
    [`${path}/${job.job_id}/result`, "build_result"],
    [datasetPath, "dataset_metadata"],
    [datasetPath + "/lineage", "dataset_lineage"],
  ]);
  const reads = new Map<string, Response>();
  function noteRead(response: Response) {
    const url = new URL(response.url());
    const operation = operations.get(url.pathname);
    if (operation && url.origin === new URL(page.url()).origin && response.request().method() === "GET") {
      reads.set(operation, response);
    }
  }

  // The detail row also contains an aria-hidden presentation symbol. Poll its exact state label.
  const buildState = page.getByTestId("dataset-build-job-state")
    .getByText(/^(QUEUED|RUNNING|SUCCEEDED|FAILED)$/);
  let assertion = "open_build_job";
  let resultHttp: Response, dataHttp: Response, lineageHttp: Response;
  page.on("response", noteRead);
  try {
    [resultHttp, dataHttp, lineageHttp] = await Promise.all([
      observe(page, "GET", `${path}/${job.job_id}/result`, 210_000),
      observe(page, "GET", datasetPath, 210_000),
      observe(page, "GET", datasetPath + "/lineage", 210_000),
      (async () => {
        await link(page, "Open admitted build job").click();
        assertion = "observation_control";
        await expect(button(page, "Start observing")).toBeVisible();
        assertion = "terminal_state";
        await observeState(page, buildState, "SUCCEEDED", 185_000);
        await capture("build-complete", { state: "SUCCEEDED" });
        await capture("dataset");
        assertion = "result_metadata_lineage";
      })(),
    ]);
  } catch (error) {
    const details: Evidence = { job_id: job.job_id, assertion, expected_state: "SUCCEEDED" };
    for (const operation of operations.values()) {
      const response = reads.get(operation);
      details[operation + "_http_status"] = response?.status() ?? 0;
    }
    const status = reads.get("build_status");
    if (status) {
      const body = await status.json().catch(() => null);
      if (["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"].includes(body?.state)) {
        details.observed_state = body.state;
      }
      if (typeof body?.error_code === "string" && /^BUILD_[A-Z_]{1,40}$/.test(body.error_code)) {
        details.build_error_code = body.error_code;
      }
    }
    const displayed = (await buildState.allTextContents())[0]?.trim();
    if (displayed && ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"].includes(displayed)) {
      details.displayed_state = displayed;
    } else if (await page.getByText("Invalid build status response", { exact: true }).isVisible()) {
      details.displayed_state = "invalid_status";
    } else {
      details.displayed_state = "absent";
    }
    await capture("build-diagnostic", details);
    throw error;
  } finally {
    page.off("response", noteRead);
  }
  for (const response of [resultHttp, dataHttp, lineageHttp]) expect(response.status()).toBe(200);
  const result: DatasetBuildResult = await resultHttp.json();
  const dataset: DatasetMetadata = await dataHttp.json();
  const lineage: DatasetLineage = await lineageHttp.json();
  expect(result).toMatchObject({ job_id: job.job_id, dataset_id: settings.dataset, version: "v1" });
  expect(dataset).toMatchObject({ dataset_id: settings.dataset, version: "v1", content_digest: result.content_digest, feature_shape: [7, 4, 9, 31] });
  expect(result.content_digest).toMatch(digest);
  expect(result.receipt_digest).toMatch(digest);
  expect(lineage).toMatchObject({ status: "complete", receipt_digest: result.receipt_digest, receipt: {
    builder, configuration, dataset: { id: settings.dataset, version: "v1", content_digest: result.content_digest }, inputs,
  } });
  await capture("dataset", {
    dataset_id: settings.dataset, version: "v1", job_id: job.job_id,
    content_digest: result.content_digest, receipt_digest: result.receipt_digest,
  }, lineageHttp);
  await capture("dataset-handoff");
  const handoff = await copy(page, "training-dataset-handoff-copy");
  expect(handoff).toContain(`dataset_id=${settings.dataset} version=v1 content_digest=${result.content_digest}`);
  await capture("dataset-handoff", {});
  return { dataset, handoff };
}

async function train(page: Page, directory: string, input: Awaited<ReturnType<typeof build>>, n: number, capture: Capture) {
  const { dataset, handoff } = input;
  const jobs = mgmt + "/training/jobs";
  const stage = `training-${n}`;
  await capture(`recipe-${n}`);
  if (n === 1) await page.getByTestId("training-dataset-handoff-link").click();
  else await page.getByTestId("nav-link-studio-training-recipes").click();
  await page.getByTestId(`configure-training-${recipe.id}-${recipe.version}`).click();
  await page.getByLabel("Resource profile").selectOption(profile);
  await page.getByLabel("Dataset handoff reference").fill(handoff);
  await button(page, "Read dataset reference").click();
  await expect(page.getByTestId("training-dataset-readback")).toContainText(dataset.content_digest);
  await button(page, "Use this dataset").click();
  await page.getByTestId("training-to-configure").click();
  const editor = page.getByTestId("training-config-raw-json-input");
  await expect(editor).toBeVisible();
  const draft: TrainingSubmission["spec"] = {
    schema_version: "1",
    recipe,
    dataset: { id: dataset.dataset_id, version: dataset.version },
    model: { architecture: "ebm_cnn_v1", config: { channels: [4, 8], features_per_pad: 4, dropout: 0.1 } },
    training: { epochs: 1, batch_size: 6, pair_sample_size: 16 },
    resource_profile_id: profile,
  };
  await editor.fill(JSON.stringify({ spec: draft }));
  await page.getByTestId("training-to-review").click();
  await page.getByText("Exact training request JSON", { exact: true }).click();
  const preview = page.getByTestId("training-preview");
  await expect(preview).toContainText('"pair_sample_size": 16');
  await capture(`recipe-${n}`, {});
  if (n === 1) {
    await capture("stop-observation");
    await operatorEvidence(directory, "hold-supervisor", "supervisor-held", {}, "state", "stopped", 45_000);
  }
  await capture(stage);
  await button(page, "Review and submit training").click();
  const specRead = observe(page, "GET", /^\/mgmt\/api\/v1\/training\/jobs\/[^/]+\/spec$/)
    .catch(() => null);
  const admission = await actOn(page, "POST", jobs, () => button(page, "Submit training job").click(), 202);
  expect(admission.request().postDataJSON()).toEqual({ spec: draft });
  expect(admission.request().headers()["idempotency-key"]).toBeTruthy();
  const job: TrainingJobDetailResponse = await admission.json();
  expect(job.job_id).toMatch(identity);
  const jobPath = `${jobs}/${job.job_id}`;
  await capture(stage, {
    job_id: job.job_id, dataset_id: dataset.dataset_id, content_digest: dataset.content_digest,
    recipe_id: recipe.id, recipe_version: recipe.version, resource_profile_id: profile,
  }, admission);
  await capture(`training-record-${n}`);
  const specResponse = await specRead;
  if (!specResponse) throw new Error("Admitted training specification was not observed");
  expect(new URL(specResponse.url()).pathname).toBe(jobPath + "/spec");
  expect(specResponse.status()).toBe(200);
  const spec: TrainingJobSpec = await specResponse.json();
  expect(spec).toMatchObject({
    ...draft, job_id: job.job_id, dataset: { ...draft.dataset, content_digest: dataset.content_digest },
  });
  expect(spec.spec_digest).toMatch(digest);
  await capture(`trained-${n}`);
  await link(page, "Open admitted training job").click();
  await expect(button(page, "Start observing")).toBeVisible();
  if (n === 1) {
    await capture("stop-observation");
    async function observeNonterminal(action: string) {
      const response = await actOn(page, "GET", jobPath, () => button(page, action).click());
      const observed: TrainingJobDetailResponse = await response.json();
      expect(observed.job_id).toBe(job.job_id);
      expect(["ACCEPTED", "QUEUED"]).toContain(observed.state);
    }
    await observeNonterminal("Start observing");
    await button(page, "Stop observing").click();
    await expect(button(page, "Resume observation")).toBeVisible();
    await observeNonterminal("Resume observation");
    await operatorEvidence(directory, "resume-supervisor", "supervisor-resumed", { job_id: job.job_id }, "job_id", job.job_id, 45_000);
  }
  await capture(`trained-${n}`);
  const trainingState = page.getByTestId("training-job-state");
  let assertion = "terminal_state";
  let finalResponse: Response;
  let final: TrainingJobDetailResponse;
  try {
    await observeState(page, trainingState, "SUCCEEDED", 360_000);
    assertion = "terminal_readback";
    finalResponse = await actOn(page, "GET", jobPath, () => button(page, "Resume observation").click());
    final = await finalResponse.json();
    expect(final).toMatchObject({ job_id: job.job_id, state: "SUCCEEDED" });
  } catch (error) {
    const displayed = (await trainingState.allTextContents())[0]?.trim();
    await capture(`training-diagnostic-${n}`, {
      job_id: job.job_id, assertion, expected_state: "SUCCEEDED",
      displayed_state: displayed && /^(ACCEPTED|QUEUED|RUNNING|RETRY_WAIT|NEEDS_RECONCILIATION|CANCEL_REQUESTED|SUCCEEDED|FAILED|CANCELLED)$/.test(displayed)
        ? displayed : "absent_or_unrecognized",
    });
    throw error;
  }
  await capture(`trained-${n}`, { job_id: job.job_id, state: final.state }, finalResponse);
  if (n === 1) await capture("stop-observation", { job_id: job.job_id, state: final.state });
  await capture(`training-record-${n}`);
  expect(final.attempt_id).toMatch(identity);
  expect(final.model_binding_id).toMatch(identity);
  await expect(page.getByRole("table", { name: "Recorded execution attempts" })).toContainText(final.attempt_id);
  const metricsResponse = await actOn(page, "GET", jobPath + "/metrics", () => button(page, "Refresh metrics").click());
  const metrics: TrainingMetrics = await metricsResponse.json();
  expect(metrics).toMatchObject({ job_id: job.job_id, attempt_id: final.attempt_id, status: "recorded" });
  expect(metrics.samples.map(sample => sample.step)).toEqual([0]);
  expect(Object.values(metrics.samples[0]!.values).every(Number.isFinite)).toBe(true);
  await capture(`training-record-${n}`, {
    job_id: job.job_id, attempt_id: final.attempt_id, binding_id: final.model_binding_id!, state: final.state,
    metrics_samples: metrics.samples.length, spec_digest: spec.spec_digest,
  }, metricsResponse);
  await capture(`binding-handoff-${n}`);
  const bindingHandoff = await copy(page, "training-model-handoff-copy");
  expect(bindingHandoff).toContain(`binding_id=${final.model_binding_id}`);
  return { job: final, bindingHandoff };
}

async function operatorEvidence(
  directory: string, requestName: string, replyName: string, request: Record<string, string>,
  field = "binding_id", expected = request[field], timeout = 180_000,
) {
  const path = join(directory, requestName + ".json");
  await writeFile(path + ".tmp", JSON.stringify(request), { mode: 0o600, flag: "wx" });
  await rename(path + ".tmp", path);
  let reply: Record<string, string> = {};
  await expect.poll(async () => {
    try {
      reply = JSON.parse(await readFile(join(directory, replyName + ".json"), "utf8"));
      return reply[field];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
  }, { timeout, intervals: [500, 1000, 2000] }).toBe(expected);
  return reply;
}

async function approve(page: Page, owner: Page, trained: Awaited<ReturnType<typeof train>>, settings: Setup, dataset: DatasetMetadata, n: number, capture: Capture) {
  await capture(`binding-handoff-${n}`);
  if (n === 2) await page.getByTestId("nav-link-studio-models").click();
  const bindingId = trained.job.model_binding_id!;
  const path = `${registry}/${bindingId}`;
  await page.getByTestId("model-handoff-textarea").fill(trained.bindingHandoff);
  await page.getByTestId("model-handoff-verify-button").click();
  const [bindingResponse, lineageResponse, evaluationsResponse] = await Promise.all([
    observe(page, "GET", path),
    observe(page, "GET", path + "/lineage"),
    observe(page, "GET", path + "/evaluation-results"),
    page.getByTestId("model-handoff-open-link").click(),
  ]);
  expect(bindingResponse.status()).toBe(200);
  const binding: TrainingBinding = await bindingResponse.json();
  expect(binding.binding_id).toBe(bindingId);
  expect(binding.manifest_digest).toMatch(digest);
  await capture(`binding-handoff-${n}`, {}, bindingResponse);
  await capture(`binding-lineage-${n}`);
  expect(lineageResponse.status()).toBe(200);
  expect(await lineageResponse.json()).toMatchObject({
    binding_id: bindingId, manifest_digest: binding.manifest_digest,
    status: "incomplete", training: null, dataset: null,
  });
  // The reviewer can approve the binding. Only the producer owns the training job.
  const ownerLineage = await actOn(owner, "GET", path + "/lineage",
    () => owner.getByTestId("training-model-handoff-link").click());
  expect(await ownerLineage.json()).toMatchObject({
    binding_id: bindingId, manifest_digest: binding.manifest_digest, status: "complete",
    training: { job_id: trained.job.job_id, attempt_id: trained.job.attempt_id },
    dataset: { id: dataset.dataset_id, version: dataset.version, content_digest: dataset.content_digest },
  });
  await capture(`binding-lineage-${n}`, {}, ownerLineage);
  await capture(`evaluation-${n}`);
  expect(evaluationsResponse.status()).toBe(200);
  const { items }: { items: TrainingEvaluation[] } = await evaluationsResponse.json();
  expect(items).toHaveLength(1);
  const evaluation = items[0]!;
  expect(evaluation).toMatchObject({
    model_binding_id: bindingId, manifest_digest: binding.manifest_digest,
    dataset_digest: dataset.content_digest, policy_version: settings.policy,
  });
  expect(evaluation.evaluation_id).toMatch(identity);
  expect(evaluation.evaluator_version).toBe("ebm-neural-v1");
  expect(evaluation.report_digest).toMatch(digest);
  await capture(`evaluation-${n}`, {
    binding_id: bindingId, registered_name: binding.registered_name, model_version: binding.model_version,
    manifest_digest: binding.manifest_digest, dataset_digest: evaluation.dataset_digest,
    evaluation_id: evaluation.evaluation_id, report_digest: evaluation.report_digest, policy_version: evaluation.policy_version,
    evaluator_version: evaluation.evaluator_version, decision: evaluation.decision,
  }, evaluationsResponse);
  await capture(`policy-${n}`);
  expect(evaluation.decision, "Persisted evaluation is the approval stop gate").toBe("APPROVED_BY_POLICY");
  await capture(`policy-${n}`, { decision: evaluation.decision });
  const modelReference = { job_id: trained.job.job_id, binding_id: bindingId, evaluation_id: evaluation.evaluation_id };
  await capture(`verify-model-${n}`);
  const verified = await operatorEvidence(settings.directory, `verify-${n}`, `verified-${n}`, modelReference);
  expect(verified).toMatchObject({ ...modelReference, report_digest: evaluation.report_digest, manifest_digest: binding.manifest_digest });
  expect(verified["binding_digest"]).toMatch(digest);
  await capture(`approval-${n}`);
  await page.getByTestId(`select-evaluation-${evaluation.evaluation_id}`).click();
  await page.getByTestId("approval-environment-select").selectOption("dev");
  await page.getByTestId("approval-review-button").click();
  const historyRead = observe(page, "GET", path + "/approvals").catch(() => null);
  const createdResponse = await actOn(page, "POST", path + "/approvals",
    () => page.getByTestId("confirm-dialog-confirm").click(), 201);
  expect(createdResponse.request().headers()["idempotency-key"]).toBeUndefined();
  expect(createdResponse.request().postDataJSON()).toEqual({ evaluation_id: evaluation.evaluation_id, environment: "dev" });
  const approval: ModelApprovalResponse = await createdResponse.json();
  expect(approval).toMatchObject({
    model_binding_id: bindingId, evaluation_id: evaluation.evaluation_id, report_digest: evaluation.report_digest,
    environment: "dev", approver_id: settings.accounts.reviewer.actor,
  });
  expect(approval.binding_digest).toBe(verified["binding_digest"]);
  await capture(`approval-admitted-${n}`, {}, createdResponse);
  await capture(`approval-history-${n}`);
  const historyResponse = await historyRead;
  if (!historyResponse) throw new Error("Approval history was not observed");
  expect(historyResponse.status()).toBe(200);
  const history = await historyResponse.json();
  expect(history.items).toContainEqual(expect.objectContaining({
    approval_id: approval.approval_id, model_binding_id: bindingId, evaluation_id: evaluation.evaluation_id,
    report_digest: evaluation.report_digest, binding_digest: approval.binding_digest, environment: "dev",
  }));
  await capture(`approval-history-${n}`, {}, historyResponse);
  await capture(`governance-${n}`);
  await page.getByTestId(`select-approval-${approval.approval_id}`).click();
  const handoff = await copy(page, "model-deployment-handoff-copy");
  for (const value of [bindingId, binding.manifest_digest, approval.binding_digest,
    evaluation.evaluation_id, evaluation.report_digest, approval.approval_id, "environment=dev"]) expect(handoff).toContain(value);
  await capture(`approval-${n}`, {
    approval_id: approval.approval_id, evaluator_version: evaluation.evaluator_version, report_digest: evaluation.report_digest,
    binding_digest: approval.binding_digest, binding_id: bindingId, evaluation_id: approval.evaluation_id,
    environment: "dev", approver_id: approval.approver_id,
  }, createdResponse);
  await capture(`publish-contract-${n}`);
  // The operator can publish only after independent verification and exact persisted reviewer approval.
  const contract = await operatorEvidence(settings.directory, `publish-${n}`, `published-${n}`, {
    ...modelReference, approval_id: approval.approval_id,
  });
  const contractDigest = contract["contract_digest"]!;
  expect(contractDigest).toMatch(digest);
  return { binding, approval, handoff, contractDigest };
}

async function deploy(
  page: Page, settings: Setup, model: Awaited<ReturnType<typeof approve>>, n: number, capture: Capture,
  historical?: DeploymentAccepted, previous?: ManagementEndpoint,
) {
  const stage = `deployment-${n}`;
  await capture(historical ? "primary-retired" : `governance-${n}`);
  await page.getByTestId("nav-link-studio-deployments").click();
  const routePath = `${deployments}/endpoints/${settings.endpoint}`;
  if (historical) {
    await link(page, "Logical endpoints").click();
    await link(page, settings.endpoint).click();
    const historicalLink = link(page, `${historical.generation} · ${historical.deployment_id}`);
    await expect.poll(async () => {
      const text = (await page.getByRole("row").filter({ has: historicalLink }).allTextContents())[0];
      if (text?.includes("RETIRED") && text.includes("Released")) return true;
      await button(page, "Refresh assignment and history").click();
      return false;
    }, { timeout: 115_000, intervals: [500, 2000] }).toBe(true);
    const detail = await actOn(page, "GET", `${deployments}/${historical.deployment_id}`, () => historicalLink.click());
    expect(await detail.json()).toMatchObject({
      endpoint_id: settings.endpoint, deployment_id: historical.deployment_id, generation: historical.generation,
      model_binding_id: model.binding.binding_id, approval_id: model.approval.approval_id, state: "RETIRED",
    });
    await capture("primary-retired", { deployment_id: historical.deployment_id, generation: historical.generation, resources_released: true }, detail);
    await capture(stage);
    await button(page, "Use this generation as rollback target").click();
    await button(page, "Review rollback").click();
  } else {
    await link(page, "New rollout").click();
    await page.getByLabel("Paste the Model Registry deployment handoff").fill(model.handoff);
    await button(page, "Read governance evidence").click();
    await page.getByTestId("rollout-to-endpoint").click();
    await expect(page.getByTestId("rollout-governance-verified")).toBeVisible();
    await capture(`governance-${n}`, {});
    await capture(`rollout-review-${n}`);
    await page.getByLabel("Logical endpoint").fill(settings.endpoint);
    await button(page, "Inspect endpoint for rollout").click();
    await page.getByTestId("rollout-to-review").click();
    await button(page, "Review rollout").click();
  }
  await expect(page.getByTestId("confirm-dialog-confirm")).toBeVisible();
  if (!historical) await capture(`rollout-review-${n}`, {});
  await capture(stage);
  const accepted = await actOn(page, "POST", historical ? `${deployments}/${historical.deployment_id}/rollback` : deployments,
    () => page.getByTestId("confirm-dialog-confirm").click(), 202);
  expect(accepted.request().headers()["idempotency-key"]).toBeUndefined();
  if (historical) expect(accepted.request().postData()).toBeNull();
  else expect(accepted.request().postDataJSON()).toEqual({
    endpoint_id: settings.endpoint, model_binding_id: model.binding.binding_id, approval_id: model.approval.approval_id,
  });
  const admitted: DeploymentAccepted = await accepted.json();
  expect(admitted.deployment_id).toMatch(identity);
  expect(admitted.generation).toBeGreaterThan(0);
  expect(admitted.state).toBe("REQUESTED");
  if (previous) {
    expect(admitted.deployment_id).not.toBe(previous.deployment_id);
    expect(admitted.generation).toBeGreaterThan(previous.generation!);
  }
  if (historical) expect(admitted.deployment_id).not.toBe(historical.deployment_id);
  await expect(page.getByTestId("deployment-admitted")).toContainText("Exact identity readback matched.");
  await capture(stage, {
    deployment_id: admitted.deployment_id, generation: admitted.generation, state: admitted.state,
    binding_id: model.binding.binding_id, approval_id: model.approval.approval_id, endpoint_id: settings.endpoint,
  }, accepted);
  await capture(`active-${n}`);
  await link(page, "Observe admitted generation").click();
  await expect(button(page, "Start observing")).toBeVisible();
  await observeState(page, page.getByTestId("deployment-state"), "ACTIVE", 270_000);
  await capture(`active-${n}`, { state: "ACTIVE" });
  await capture(`route-${n}`);
  await expect(page.getByTestId("deployment-route-verification")).toHaveText("Matching active SQL route");
  const [routeResponse, historyResponse] = await Promise.all([
    observe(page, "GET", routePath),
    observe(page, "GET", routePath + "/history"),
    button(page, "Refresh SQL route evidence").click(),
  ]);
  expect(routeResponse.status()).toBe(200);
  expect(historyResponse.status()).toBe(200);
  const route: ManagementEndpoint = await routeResponse.json();
  const assignment = {
    deployment_id: admitted.deployment_id, generation: admitted.generation, endpoint_id: settings.endpoint,
    model_binding_id: model.binding.binding_id, approval_id: model.approval.approval_id,
  };
  expect(route).toMatchObject({
    ...assignment, route_state: "active", readiness: "unknown", environment: "dev",
    manifest_digest: model.binding.manifest_digest, registered_name: model.binding.registered_name,
    model_version: model.binding.model_version,
  });
  const history: { items: DeploymentRecord[] } = await historyResponse.json();
  const row = history.items.find(item => item.deployment_id === admitted.deployment_id);
  expect(row).toMatchObject({ ...assignment, state: "ACTIVE", routed: true, route_revision: route.route_revision });
  expect(row?.spec_digest).toMatch(digest);
  expect(route.route_revision).toBeGreaterThan(previous?.route_revision ?? 0);
  await capture(`route-${n}`, {
    deployment_id: admitted.deployment_id, generation: admitted.generation, endpoint_id: settings.endpoint,
    binding_id: model.binding.binding_id, approval_id: model.approval.approval_id, route_revision: route.route_revision,
    manifest_digest: model.binding.manifest_digest, spec_digest: row!.spec_digest, state: "ACTIVE",
  }, routeResponse);
  return { admitted, route, specDigest: row!.spec_digest };
}

async function predict(page: Page, settings: Setup, model: Awaited<ReturnType<typeof approve>>, rollout: Awaited<ReturnType<typeof deploy>>, n: number, capture: Capture) {
  await capture(`gateway-${n}`);
  const { route, specDigest } = rollout;
  // The prediction-only role independently discovers the endpoint. It cannot open the Management proof page.
  if (n > 1) await page.getByTestId("nav-link-portal-catalog").click();
  const observed = await actOn(page, "GET", `${gateway}/prediction/endpoints/${settings.endpoint}`,
    () => page.getByTestId(`portal-open-${settings.endpoint}`).click());
  const discovery: EndpointDetail = await observed.json();
  const provenance = {
    endpoint_id: settings.endpoint, deployment_id: route.deployment_id, generation: route.generation,
    registered_model: route.registered_name, model_version: route.model_version, manifest_digest: route.manifest_digest,
    input_schema_version: "ebm-spectrogram-input-v1",
  };
  expect(discovery).toMatchObject({
    ...provenance, model_binding_id: route.model_binding_id, route_revision: route.route_revision,
    readiness: "unknown", contract_status: "complete", contract_digest: model.contractDigest,
    contract: { output_schema_version: "ebm-neural-output-v1" },
  });
  await capture(`gateway-${n}`, {
    endpoint_id: settings.endpoint, deployment_id: rollout.admitted.deployment_id, generation: rollout.admitted.generation,
    contract_digest: model.contractDigest, route_revision: route.route_revision, manifest_digest: model.binding.manifest_digest,
    readiness: "unknown",
  }, observed);
  await capture(`portal-contract-${n}`);
  await page.getByTestId("portal-tab-contract").click();
  await expect(page.getByTestId("contract-raw-input-schema")).toBeVisible();
  await capture(`portal-contract-${n}`, {});
  await capture(`prediction-http-${n}`);
  await page.getByTestId("portal-tab-playground").click();
  const submit = page.getByTestId("submit-prediction-button");
  if (n === 1) {
    await capture("invalid-prediction-ui");
    await page.getByTestId("mode-json-button").click();
    await page.getByTestId("raw-json-editor").fill(JSON.stringify({ ...discovery.request_example, instances: [] }));
    await expect(submit).toBeDisabled();
    await page.getByTestId("reset-example-button").click();
    await capture("invalid-prediction-ui", { ui_blocked: true });
  }
  await capture(`prediction-http-${n}`);
  const response = await actOn(page, "POST", gateway + "/prediction/predict", () => submit.click());
  expect(response.request().postDataJSON()).toEqual(discovery.request_example);
  const result: GatewayPredictionResult = await response.json();
  expect(result.predictions).toHaveLength(discovery.request_example?.instances instanceof Array ? discovery.request_example.instances.length : -1);
  for (const output of result.predictions) {
    if (!("latent" in output)) throw new Error("Prediction did not return the EBM output shape");
    expect(output).toMatchObject({ score_kind: "uncalibrated_latent_mean_plus_std" });
    expect(output.latent).toHaveLength(112);
    expect(Number(output.sigma)).toBeGreaterThanOrEqual(0);
    expect([output.mu, output.sigma, output.raw_nn_score, ...output.latent].every(Number.isFinite)).toBe(true);
  }
  await capture(`prediction-http-${n}`, { instances: result.predictions.length }, response);
  await capture(`prediction-${n}`);
  expect(result.provenance).toMatchObject({ ...provenance, spec_digest: specDigest });
  expect(result.request_id).toMatch(identity);
  expect(response.headers()["x-request-id"]).toBe(result.request_id);
  await expect(page.getByTestId("provenance-deployment")).toContainText(rollout.admitted.deployment_id);
  await capture(`prediction-${n}`, {
    endpoint_id: settings.endpoint, deployment_id: rollout.admitted.deployment_id, generation: rollout.admitted.generation,
    registered_name: model.binding.registered_name, model_version: model.binding.model_version,
    manifest_digest: model.binding.manifest_digest, spec_digest: specDigest, request_id: result.request_id,
    input_schema_version: provenance.input_schema_version, instances: result.predictions.length,
  }, response);
}

let settings: Setup;
test.beforeAll(async () => { settings = await setup(); });

test("C3 full EBM lifecycle, replacement and rollback with real browser provenance", async ({ browser }) => {
  test.setTimeout(32 * 60_000);
  const evidence: Record<string, Evidence> = {};
  const raw = join(settings.directory, "browser-evidence.json");
  const started = performance.now();
  const capture: Capture = async (stage, details, response) => {
    const correlation = response?.headers()["x-request-id"];
    if (details !== undefined) evidence[stage] = {
      ...details, elapsed_ms: Math.round(performance.now() - started),
      ...(response ? { http_status: response.status() } : {}),
      ...(correlation && identity.test(correlation) ? { correlation_id: correlation } : {}),
    };
    await writeFile(raw + ".tmp", JSON.stringify({ stage, evidence }), { mode: 0o600 });
    await rename(raw + ".tmp", raw);
  };
  const writes: string[] = [];
  const contexts: Awaited<ReturnType<typeof signIn>>[] = [];
  async function enter(role: keyof Setup["accounts"], path: string) {
    await capture(`login-${role}`);
    const session = await signIn(browser, settings.accounts[role], path);
    contexts.push(session);
    session.page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && !path.includes("/identity/")) writes.push(path);
    });
    await capture(`login-${role}`, { actor: settings.accounts[role].actor, http_status: 200 });
    return session.page;
  }
  try {
    const producer = await enter("producer", "/studio/sources");
    const first = await ingest(producer, settings.sources[0], capture);
    await producer.getByTestId("nav-link-studio-sources").click();
    const second = await ingest(producer, settings.sources[1], capture);
    await capture("snapshot-handoff");
    expect(first.published.snapshot_id).not.toBe(second.published.snapshot_id);
    await capture("snapshot-handoff", {});
    const input = await build(producer, settings, [first, second], capture);
    const firstTraining = await train(producer, settings.directory, input, 1, capture);
    const reviewer = await enter("reviewer", "/studio/models");
    const primary = await approve(reviewer, producer, firstTraining, settings, input.dataset, 1, capture);
    const deployer = await enter("deployer", "/studio/deployments");
    const initial = await deploy(deployer, settings, primary, 1, capture);
    const predictor = await enter("predictor", "/portal");
    await expect(predictor.getByTestId("nav-link-studio-deployments")).toHaveCount(0);
    await predict(predictor, settings, primary, initial, 1, capture);

    const secondTraining = await train(producer, settings.directory, input, 2, capture);
    const secondary = await approve(reviewer, producer, secondTraining, settings, input.dataset, 2, capture);
    await capture("secondary-binding");
    expect(secondary.binding.binding_id).not.toBe(primary.binding.binding_id);
    expect(secondary.binding.registered_name).toBe(primary.binding.registered_name);
    expect(secondary.binding.model_version).not.toBe(primary.binding.model_version);
    await capture("secondary-binding", {});
    const replacement = await deploy(deployer, settings, secondary, 2, capture, undefined, initial.route);
    await predict(predictor, settings, secondary, replacement, 2, capture);
    const rollback = await deploy(deployer, settings, primary, 3, capture, initial.admitted, replacement.route);
    await predict(predictor, settings, primary, rollback, 3, capture);

    const foreign = await enter("foreign", "/portal");
    const foreignCatalog = await actOn(foreign, "GET", gateway + "/prediction/endpoints",
      () => foreign.getByTestId("portal-catalog-refresh").click());
    expect(await foreignCatalog.json()).toMatchObject({ items: [], next_cursor: null });
    await expect(foreign.getByText("No active prediction endpoints on this page", { exact: true })).toBeVisible();
    await expect(foreign.getByTestId(`portal-open-${settings.endpoint}`)).toHaveCount(0);
    await capture("foreign-catalog", {});
    await capture("logout");
    await predictor.getByTestId("account-menu-trigger").click();
    await predictor.getByTestId("sign-out-button").click();
    await expect(predictor.getByTestId("login-form")).toBeVisible();
    await expect(predictor.getByTestId("provenance-deployment")).toHaveCount(0);
    await capture("logout", { ui_blocked: true });
    await capture("browser-complete");
    expect(writes).toEqual([
      mgmt + "/ingestion/jobs", mgmt + "/ingestion/jobs", mgmt + "/datasets/build-jobs",
      mgmt + "/training/jobs", `${registry}/${primary.binding.binding_id}/approvals`, deployments, gateway + "/prediction/predict",
      mgmt + "/training/jobs", `${registry}/${secondary.binding.binding_id}/approvals`, deployments, gateway + "/prediction/predict",
      `${deployments}/${initial.admitted.deployment_id}/rollback`, gateway + "/prediction/predict",
    ]);
    expect(evidence["stop-observation"], "Stop and resume require an actual observable interval").toBeDefined();
    await capture("browser-complete", { explicit_requests: writes.length });
  } finally {
    await Promise.all(contexts.map(session => session.context.close()));
  }
});
