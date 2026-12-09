import { expect, test } from "@playwright/test";
import type {
  ModelApprovalPageResponse,
  ModelApprovalResponse,
  ModelBindingPageResponse,
  ModelContractResponse,
  ModelEvaluationPageResponse,
  ModelLineageResponse,
  TrainingBinding,
} from "../src/api/management/client";

const SHA256_DIGEST = /^[a-f0-9]{64}$/;
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function fixture(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required model-governance fixture variable ${name}`);
  }
  return value;
}

test("B5-E2E-GOVERNANCE: inspect real registered EBM binding, contract, lineage, evaluation, explicitly approve for staging, verify persisted history, and copy Deployment handoff", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);

  const tenant = fixture("GOVERNANCE_TENANT");
  const user = fixture("GOVERNANCE_USER");
  const password = fixture("GOVERNANCE_PASSWORD");
  const bindingId = fixture("GOVERNANCE_BINDING_ID");
  const expectedName = fixture("GOVERNANCE_REGISTERED_NAME");
  const expectedVersion = fixture("GOVERNANCE_MODEL_VERSION");
  const expectedManifestDigest = fixture("GOVERNANCE_MANIFEST_DIGEST");
  const expectedBindingDigest = fixture("GOVERNANCE_BINDING_DIGEST");
  const expectedEvaluationId = fixture("GOVERNANCE_EVALUATION_ID");
  const expectedReportDigest = fixture("GOVERNANCE_REPORT_DIGEST");
  const targetEnvironment = (process.env["GOVERNANCE_APPROVAL_ENVIRONMENT"] ?? "staging").trim();

  if (
    !SAFE_KEY.test(bindingId) ||
    !SAFE_KEY.test(expectedVersion) ||
    !SAFE_KEY.test(expectedEvaluationId) ||
    !SHA256_DIGEST.test(expectedManifestDigest) ||
    !SHA256_DIGEST.test(expectedBindingDigest) ||
    !SHA256_DIGEST.test(expectedReportDigest)
  ) {
    throw new Error("Invalid immutable model governance fixture identity or SHA-256 digest");
  }
  if (targetEnvironment !== "dev" && targetEnvironment !== "staging") {
    throw new Error(
      `Disposable qualification environment must be 'dev' or 'staging' (received '${targetEnvironment}')`,
    );
  }

  let approvalPostCount = 0;
  let deploymentMutationCount = 0;
  const approvalPostHeaders: Array<Record<string, string>> = [];

  page.on("request", (req) => {
    const pathname = new URL(req.url()).pathname;
    if (
      req.method() === "POST" &&
      pathname === `/mgmt/api/v1/model_registry/bindings/${bindingId}/approvals`
    ) {
      approvalPostCount += 1;
      approvalPostHeaders.push(req.headers());
    }
    if (req.method() === "POST" && pathname.includes("/deployments")) {
      deploymentMutationCount += 1;
    }
  });

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/studio/models");
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(user);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(user);

  // Filter exact binding via Model Registry Explorer
  await page.getByTestId("registry-filter-name").fill(expectedName);
  await page.getByTestId("registry-filter-version").fill(expectedVersion);
  const filteredBindingsPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).pathname === "/mgmt/api/v1/model_registry/bindings" &&
      res.ok(),
  );
  await page.getByTestId("registry-apply-filters").click();
  const filteredBindings: ModelBindingPageResponse = await (await filteredBindingsPromise).json();
  expect(
    filteredBindings.items.some(
      (item) =>
        item.binding_id === bindingId &&
        item.manifest_digest === expectedManifestDigest &&
        item.binding_digest === expectedBindingDigest,
    ),
  ).toBe(true);

  // Open exact binding detail & capture authoritative governance reads
  const detailPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).pathname === `/mgmt/api/v1/model_registry/bindings/${bindingId}` &&
      res.ok(),
  );
  const contractPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).pathname === `/mgmt/api/v1/model_registry/bindings/${bindingId}/contract` &&
      res.ok(),
  );
  const lineagePromise = page.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).pathname === `/mgmt/api/v1/model_registry/bindings/${bindingId}/lineage` &&
      res.ok(),
  );
  const evaluationsPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).pathname ===
        `/mgmt/api/v1/model_registry/bindings/${bindingId}/evaluation-results` &&
      res.ok(),
  );

  await page.getByTestId(`open-binding-${bindingId}`).click();

  const detail: TrainingBinding = await (await detailPromise).json();
  expect(detail).toMatchObject({
    binding_id: bindingId,
    registered_name: expectedName,
    model_version: expectedVersion,
    manifest_digest: expectedManifestDigest,
  });

  const contract: ModelContractResponse = await (await contractPromise).json();
  expect(contract.binding_id).toBe(bindingId);
  expect(contract.manifest_digest).toBe(expectedManifestDigest);

  const lineage: ModelLineageResponse = await (await lineagePromise).json();
  expect(lineage.binding_id).toBe(bindingId);
  expect(lineage.manifest_digest).toBe(expectedManifestDigest);

  const evaluations: ModelEvaluationPageResponse = await (await evaluationsPromise).json();
  const targetEval = evaluations.items.find((row) => row.evaluation_id === expectedEvaluationId);
  expect(targetEval).toBeDefined();
  expect(targetEval?.decision).toBe("APPROVED_BY_POLICY");
  expect(targetEval?.report_digest).toBe(expectedReportDigest);

  // Verify verified binding_digest rendered from summary lookup
  await expect(page.getByTestId("binding-detail-binding-digest")).toHaveText(expectedBindingDigest);
  await page.getByRole("link", { name: "Evaluations", exact: true }).click();
  const evidence = page.getByRole("row").filter({ has: page.getByTestId(`select-evaluation-${expectedEvaluationId}`) });
  await evidence.getByText("Report and metrics", { exact: true }).click();
  await expect(evidence).toContainText(expectedReportDigest);

  // Explicitly select evaluation and target environment, review, and confirm approval
  await page.getByTestId(`select-evaluation-${expectedEvaluationId}`).click();
  await page.getByTestId("approval-environment-select").selectOption(targetEnvironment);
  await page.getByTestId("approval-review-button").click();

  const approvalPostPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "POST" &&
      new URL(res.url()).pathname === `/mgmt/api/v1/model_registry/bindings/${bindingId}/approvals`,
  );
  const historyReadbackPromise = page.waitForResponse(
    (res) =>
      res.request().method() === "GET" &&
      new URL(res.url()).pathname === `/mgmt/api/v1/model_registry/bindings/${bindingId}/approvals` &&
      res.ok(),
  );

  await page.getByTestId("confirm-dialog-confirm").click();
  const postRes = await approvalPostPromise;
  expect(postRes.status()).toBe(201);
  expect(approvalPostCount).toBe(1);
  expect(approvalPostHeaders[0]?.["idempotency-key"]).toBeUndefined();
  expect(deploymentMutationCount).toBe(0);

  const created: ModelApprovalResponse = await postRes.json();
  expect(created).toMatchObject({
    model_binding_id: bindingId,
    evaluation_id: expectedEvaluationId,
    report_digest: expectedReportDigest,
    binding_digest: expectedBindingDigest,
    environment: targetEnvironment,
  });

  await expect(page.getByTestId("created-approval-id")).toHaveText(created.approval_id);

  const historyPage: ModelApprovalPageResponse = await (await historyReadbackPromise).json();
  expect(
    historyPage.items.some(
      (item) =>
        item.approval_id === created.approval_id &&
        item.model_binding_id === bindingId &&
        item.evaluation_id === expectedEvaluationId &&
        item.report_digest === expectedReportDigest &&
        item.binding_digest === expectedBindingDigest &&
        item.environment === targetEnvironment,
    ),
  ).toBe(true);

  // Select created approval and copy exact Deployment Workspace handoff
  await page.getByTestId(`select-approval-${created.approval_id}`).click();
  await expect(page.getByTestId("model-deployment-handoff")).toBeVisible();
  await page.getByTestId("model-deployment-handoff-copy").click();
  const handoff = await page.evaluate(() => navigator.clipboard.readText());
  expect(handoff).toContain(`binding_id=${bindingId}`);
  expect(handoff).toContain(`manifest_digest=${expectedManifestDigest}`);
  expect(handoff).toContain(`binding_digest=${expectedBindingDigest}`);
  expect(handoff).toContain(`evaluation_id=${expectedEvaluationId}`);
  expect(handoff).toContain(`report_digest=${expectedReportDigest}`);
  expect(handoff).toContain(`approval_id=${created.approval_id}`);
  expect(handoff).toContain(`environment=${targetEnvironment}`);
  expect(deploymentMutationCount).toBe(0);

  await test.info().attach("model-governance-evidence", {
    contentType: "application/json",
    body: JSON.stringify({
      binding_id: bindingId,
      registered_name: expectedName,
      model_version: expectedVersion,
      manifest_digest: expectedManifestDigest,
      binding_digest: expectedBindingDigest,
      contract_status: contract.status,
      lineage_status: lineage.status,
      evaluation_id: expectedEvaluationId,
      approval_id: created.approval_id,
      environment: created.environment,
      approval_post_count: approvalPostCount,
      deployment_mutation_count: deploymentMutationCount,
    }),
  });
});
