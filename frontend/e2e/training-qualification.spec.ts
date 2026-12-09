import { expect, test } from "@playwright/test";
import type {
  TrainingBinding, TrainingEvaluation, TrainingJobDetailResponse, TrainingJobSpec, TrainingMetrics, TrainingSubmission,
} from "../src/api/management/client";

const digest = /^[a-f0-9]{64}$/;
const datasetKey = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function fixture(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required training fixture variable ${name}`);
  return value;
}

test("B4-E2E-TRAINING: verify an actual EBM admission, recorded evidence and immutable binding", async ({ page, context }) => {
  test.setTimeout(420_000);
  const tenant = fixture("TRAINING_TENANT");
  const user = fixture("TRAINING_USER");
  const password = fixture("TRAINING_PASSWORD");
  const id = fixture("TRAINING_DATASET_ID");
  const version = fixture("TRAINING_DATASET_VERSION");
  const contentDigest = fixture("TRAINING_DATASET_DIGEST");
  if (![id, version].every(value => datasetKey.test(value) && value !== "latest") || !digest.test(contentDigest)) {
    throw new Error("Training requires exact immutable dataset identities and a lowercase SHA-256 digest");
  }

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/studio/training/recipes");
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(user);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(user);
  await page.getByTestId("configure-training-ebm_poc_replay_v1-1.0.0").click();
  await page.getByLabel("Resource profile").selectOption("cpu-ebm-v1");
  await page.getByLabel("Dataset handoff reference").fill(
    `handoff_role=Training Workspace\nkind=dataset_version dataset_id=${id} version=${version} content_digest=${contentDigest}`,
  );
  await page.getByRole("button", { name: "Read dataset reference" }).click();
  await expect(page.getByTestId("training-dataset-readback")).toContainText(contentDigest);
  await page.getByRole("button", { name: "Use this dataset" }).click();
  await page.getByTestId("training-to-configure").click();
  await expect(page.getByTestId("training-config-raw-json-input")).toBeVisible();
  await page.getByTestId("training-to-review").click();
  await page.getByText("Exact training request JSON", { exact: true }).click();
  const preview: TrainingSubmission = JSON.parse(await page.getByTestId("training-preview").innerText());
  expect(preview.spec).toMatchObject({
    recipe: { id: "ebm_poc_replay_v1", version: "1.0.0" },
    dataset: { id, version },
    resource_profile_id: "cpu-ebm-v1",
    model: { architecture: "ebm_cnn_v1" },
  });

  const observeGet = (path: string) => page.waitForResponse(response =>
    response.request().method() === "GET" && new URL(response.url()).pathname === `/mgmt/api/v1${path}` &&
    response.ok(), { timeout: 35_000 });
  await page.getByRole("button", { name: "Review and submit training" }).click();
  const admission = page.waitForResponse(response =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/mgmt/api/v1/training/jobs");
  // Attach a response listener before the POST so even immediate spec readback is observed.
  const specResponse = page.waitForResponse(response =>
    response.request().method() === "GET" && /^\/mgmt\/api\/v1\/training\/jobs\/[^/]+\/spec$/.test(new URL(response.url()).pathname),
  );
  await page.getByRole("button", { name: "Submit training job", exact: true }).click();
  const accepted = await admission;
  expect(accepted.status()).toBe(202);
  expect(accepted.request().postDataJSON()).toEqual(preview);
  expect(accepted.request().headers()["idempotency-key"]).toBeTruthy();
  const job: TrainingJobDetailResponse = await accepted.json();
  const spec: TrainingJobSpec = await (await specResponse).json();
  expect(spec).toMatchObject({
    ...preview.spec, job_id: job.job_id, dataset: { id, version, content_digest: contentDigest },
    retry_of_job_id: preview.retry_of_job_id ?? null,
  });
  expect(spec.spec_digest).toMatch(digest);
  await page.getByRole("link", { name: "Open admitted training job" }).click();

  const status = page.getByTestId("training-job-state");
  const jobOperation = `/training/jobs/${job.job_id}`;
  const firstRead = observeGet(jobOperation);
  await page.getByRole("button", { name: "Start observing" }).click();
  await firstRead;
  let resumes = 0;
  await expect.poll(async () => {
    const state = (await status.textContent({ timeout: 1000 }).catch(() => ""))?.trim();
    if (state === "FAILED" || state === "CANCELLED") throw new Error(`Training entered terminal state ${state}`);
    if (await page.getByText("Observation budget elapsed. Resume to read the current state.").isVisible() && resumes < 2) {
      resumes += 1;
      await page.getByRole("button", { name: "Resume observation" }).click();
    }
    return state;
  }, { timeout: 365_000, intervals: [1000] }).toBe("SUCCEEDED");

  const finalRead = observeGet(jobOperation);
  await page.getByRole("button", { name: "Resume observation" }).click();
  const final: TrainingJobDetailResponse = await (await finalRead).json();
  expect(final.state).toBe("SUCCEEDED");
  expect(final.model_binding_id).toMatch(datasetKey);
  await expect(page.getByRole("table", { name: "Recorded execution attempts" })).toContainText(final.attempt_id);
  const metricsResponse = observeGet(`${jobOperation}/metrics`);
  await page.getByRole("button", { name: "Refresh metrics" }).click();
  const metrics: TrainingMetrics = await (await metricsResponse).json();
  expect(metrics).toMatchObject({ job_id: job.job_id, attempt_id: final.attempt_id, status: "recorded" });
  expect(metrics.samples.length).toBeGreaterThan(0);
  await expect(page.getByTestId("training-metrics").getByRole("table")).toBeVisible();

  const bindingOperation = `/model_registry/bindings/${final.model_binding_id}`;
  // Read the public evidence endpoint again through the authenticated SPA.
  // The app reacquires binding and evaluation evidence when observation starts after remount.
  await page.getByRole("link", { name: "All training jobs" }).click();
  await page.goBack();
  const bindingResponse = observeGet(bindingOperation);
  const evaluationsResponse = observeGet(`${bindingOperation}/evaluation-results`);
  await page.getByRole("button", { name: "Start observing" }).click();
  const binding: TrainingBinding = await (await bindingResponse).json();
  expect(binding.binding_id).toEqual(final.model_binding_id);
  expect(binding.manifest_digest).toMatch(digest);
  const evaluations: { items: TrainingEvaluation[] } = await (await evaluationsResponse).json();
  expect(evaluations.items.length).toBeGreaterThan(0);
  for (const row of evaluations.items) {
    expect(row).toMatchObject({ model_binding_id: binding.binding_id, manifest_digest: binding.manifest_digest, dataset_digest: contentDigest });
    expect(row.report_digest).toMatch(digest);
    await expect(page.getByRole("table", { name: "Evaluation decisions for this binding" })).toContainText(row.decision);
  }
  const decision = process.env["TRAINING_EXPECTED_EVALUATION_DECISION"];
  if (decision) expect(evaluations.items.map(row => row.decision)).toContain(decision);
  await page.getByTestId("training-model-handoff-copy").click();
  const handoff = await page.evaluate(() => navigator.clipboard.readText());
  for (const [key, value] of Object.entries(binding)) expect(handoff).toContain(`${key}=${value}`);
  await test.info().attach("training-evidence", {
    contentType: "application/json",
    body: JSON.stringify({
      job_id: job.job_id, admission_status: accepted.status(), state: final.state, revision: final.revision,
      attempt_id: final.attempt_id, spec_digest: spec.spec_digest, dataset: spec.dataset, recipe: spec.recipe,
      recorded_samples: metrics.samples.length, binding_id: binding.binding_id, manifest_digest: binding.manifest_digest,
      evaluations: evaluations.items.map(row => ({ evaluation_id: row.evaluation_id, decision: row.decision, report_digest: row.report_digest })),
    }),
  });
});
