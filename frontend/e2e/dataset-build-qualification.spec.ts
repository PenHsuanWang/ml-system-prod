import { expect, test } from "@playwright/test";
import type {
  DatasetBuildJob,
  DatasetBuildResult,
  DatasetLineage,
  DatasetMetadata,
} from "../src/api/management/client";

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const digest = /^[a-f0-9]{64}$/;

function fixture(name: string): string {
  const value = process.env[name];
  if (!value)
    throw new Error(`Missing required dataset-build fixture variable ${name}`);
  return value;
}

test("B3-E2E-DATASET: build from exact published snapshots and inspect the immutable training handoff", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const tenant = fixture("DATASET_BUILD_TENANT");
  const user = fixture("DATASET_BUILD_USER");
  const password = fixture("DATASET_BUILD_PASSWORD");
  const version = fixture("DATASET_BUILD_BUILDER_VERSION");
  const dataset = fixture("DATASET_BUILD_DATASET_ID");
  const datasetVersion = fixture("DATASET_BUILD_DATASET_VERSION");
  const recipe = fixture("DATASET_BUILD_RECIPE_ID");
  const segment = fixture("DATASET_BUILD_SEGMENT_ID");
  const inputs = (["fdc", "wafer"] as const).map((role) => {
    const pair = fixture(`DATASET_BUILD_${role.toUpperCase()}_SNAPSHOT`).split(
      ":",
    );
    if (
      pair.length !== 2 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(pair[0] ?? "") ||
      !digest.test(pair[1] ?? "")
    ) {
      throw new Error(
        "Snapshot fixtures must pair a safe ID with an exact lowercase SHA-256 digest",
      );
    }
    return { role, snapshot_id: pair[0]!, manifest_digest: pair[1]! };
  });
  if (
    !["1.0.0", "2.0.0"].includes(version) ||
    !identifier.test(dataset) ||
    !identifier.test(datasetVersion) ||
    datasetVersion === "latest" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(recipe) ||
    !/^[1-9]\d*$/.test(segment) ||
    inputs[0]?.snapshot_id === inputs[1]?.snapshot_id
  ) {
    throw new Error(
      "Invalid immutable dataset fixture identities or builder configuration",
    );
  }

  await page.goto("/studio/datasets");
  await expect(page.getByTestId("sign-in-button")).toBeEnabled();
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(user);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(user);
  await page.getByTestId("nav-link-studio-builders").click();
  await page.getByTestId(`configure-builder-ebm-dataset-builder-${version}`).click();
  await expect(
    page.getByRole("heading", { name: `ebm-dataset-builder@${version}` }),
  ).toBeVisible();

  for (const input of inputs) {
    await expect(
      page.getByTestId(`build-snapshot-picker-select-${input.snapshot_id}`),
    ).toBeVisible();
    await page.getByLabel("Input role").selectOption(input.role);
    await page.getByLabel("Paste snapshot reference").fill(
      JSON.stringify({
        snapshot_id: input.snapshot_id,
        manifest_digest: input.manifest_digest,
      }),
    );
    await page.getByRole("button", { name: "Assign pasted reference" }).click();
  }
  await page.getByRole("button", { name: "Verify selected inputs" }).click();
  await expect(page.getByTestId("build-verified-inputs")).toBeVisible();
  await page.getByTestId("dataset-build-to-configure").click();
  await page.getByTestId("field-dataset_id").fill(dataset);
  await page.getByTestId("field-version").fill(datasetVersion);
  await page.getByTestId("field-configuration.recipe_id").fill(recipe);
  await page.getByTestId("field-configuration.segment_id").fill(segment);
  await page.getByTestId("dataset-build-to-review").click();
  await page.getByText("Exact build request JSON", { exact: true }).click();
  const preview = JSON.parse(
    await page.getByTestId("dataset-build-preview").innerText(),
  );
  expect(preview).toMatchObject({
    dataset_id: dataset,
    version: datasetVersion,
    builder_version: version,
    inputs,
  });
  await page.getByRole("button", { name: "Review and submit build" }).click();
  const admissionResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/mgmt/api/v1/datasets/build-jobs",
  );
  await page
    .getByRole("button", { name: "Submit build job", exact: true })
    .click();
  const admitted = await admissionResponse;
  expect(admitted.status()).toBe(202);
  expect(admitted.request().postDataJSON()).toEqual(preview);
  const job: DatasetBuildJob = await admitted.json();
  expect(job).toMatchObject({ dataset_id: dataset, version: datasetVersion });
  await page.getByRole("link", { name: "Open admitted build job" }).click();

  const resultResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
      `/mgmt/api/v1/datasets/build-jobs/${job.job_id}/result`,
    { timeout: 190_000 },
  );
  const metadataPath = `/mgmt/api/v1/datasets/${dataset}/versions/${datasetVersion}`;
  const metadataResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === metadataPath,
    { timeout: 190_000 },
  );
  const lineageResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${metadataPath}/lineage`,
    { timeout: 190_000 },
  );
  await page.getByRole("button", { name: "Start observing" }).click();
  const jobState = page.getByTestId("dataset-build-job-state");
  const elapsed = page.getByText(
    "Observation budget elapsed. Resume to read the current state.",
    { exact: true },
  );
  let resumed = false;
  await expect
    .poll(
      async () => {
        if (!resumed && (await elapsed.isVisible())) {
          await page.getByRole("button", { name: "Resume observation" }).click();
          resumed = true;
        }
        return (await jobState.allTextContents()).join("");
      },
      { timeout: 180_000, intervals: [500, 1_000] },
    )
    .toContain("SUCCEEDED");
  const [resultHttp, metadataHttp, lineageHttp] = await Promise.all([
    resultResponse,
    metadataResponse,
    lineageResponse,
  ]);
  for (const response of [resultHttp, metadataHttp, lineageHttp])
    expect(response.status()).toBe(200);
  const result: DatasetBuildResult = await resultHttp.json();
  const metadata: DatasetMetadata = await metadataHttp.json();
  const lineage: DatasetLineage = await lineageHttp.json();
  expect(result).toMatchObject({
    job_id: job.job_id,
    dataset_id: dataset,
    version: datasetVersion,
    dataset_url: metadataPath,
  });
  expect(result.content_digest).toMatch(digest);
  expect(result.receipt_digest).toMatch(digest);
  expect(metadata).toMatchObject({
    dataset_id: dataset,
    version: datasetVersion,
    content_digest: result.content_digest,
  });
  expect(lineage).toMatchObject({
    status: "complete",
    receipt_digest: result.receipt_digest,
    receipt: {
      builder: { id: "ebm-dataset-builder", version },
      dataset: {
        id: dataset,
        version: datasetVersion,
        content_digest: result.content_digest,
      },
    },
  });
  expect(
    lineage.receipt?.inputs.map(({ role, snapshot_id, manifest_digest }) => ({
      role,
      snapshot_id,
      manifest_digest,
    })),
  ).toEqual(inputs);
  await expect(page.getByTestId("dataset-content-digest")).toHaveText(
    result.content_digest,
  );
  await expect(page.getByTestId("dataset-receipt-digest")).toHaveText(
    result.receipt_digest,
  );
  await expect(page.getByTestId("training-dataset-handoff-copy")).toBeEnabled();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByTestId("training-dataset-handoff-copy").click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain(
      `dataset_id=${dataset} version=${datasetVersion} content_digest=${result.content_digest}`,
    );
  await expect(
    page.getByTestId("training-dataset-handoff-resources"),
  ).toContainText(`dataset=${dataset}@${datasetVersion}`);
});
