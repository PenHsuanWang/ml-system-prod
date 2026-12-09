import { expect, test, type Page } from "@playwright/test";
import type { DeploymentAccepted, DeploymentDetail, ManagementEndpoint } from "../src/api/management/client";
import type { EndpointDetail, GatewayPredictionResult } from "../src/api/prediction/client";
import { parseDeploymentHandoff, validEndpoint, type DeploymentHandoff } from "../src/features/deployments/deploymentDomain";

const workspace = "/studio/deployments";
const api = "/mgmt/api/v1/deployments";

function fixture(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required disposable deployment fixture: ${key}`);
  return value;
}

async function openDeploymentWorkspace(page: Page) {
  const entry = page.getByTestId("nav-link-studio-deployments");
  if (!(await entry.isVisible())) await page.getByTestId("workspace-tab-studio").click();
  await entry.click();
}

async function submitRollout(page: Page, endpoint: string, text: string): Promise<DeploymentAccepted> {
  await openDeploymentWorkspace(page);
  await page.getByRole("link", { name: "New rollout" }).click();
  await page.getByLabel("Paste the Model Registry deployment handoff").fill(text);
  await page.getByRole("button", { name: "Read governance evidence" }).click();
  await page.getByTestId("rollout-to-endpoint").click();
  await expect(page.getByTestId("rollout-governance-verified")).toBeVisible();
  await page.getByLabel("Logical endpoint").fill(endpoint);
  await page.getByRole("button", { name: "Inspect endpoint for rollout" }).click();
  await page.getByTestId("rollout-to-review").click();
  await page.getByRole("button", { name: "Review rollout", exact: true }).click();
  return confirmAdmission(page, api);
}

async function confirmAdmission(page: Page, path: string): Promise<DeploymentAccepted> {
  const responsePromise = page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === "POST");
  await page.getByTestId("confirm-dialog-confirm").click();
  const response = await responsePromise;
  expect(response.status()).toBe(202);
  expect(response.request().headers()["idempotency-key"]).toBeUndefined();
  const data = await response.json() as DeploymentAccepted;
  expect(data.state).toBe("REQUESTED");
  expect(data.generation).toBeGreaterThan(0);
  await expect(page.getByTestId("deployment-admitted")).toContainText("Exact identity readback matched.");
  await page.getByRole("link", { name: "Observe admitted generation" }).click();
  await expect(page.getByTestId("deployment-generation")).toHaveText(String(data.generation));
  return data;
}

async function activeRoute(page: Page, endpoint: string, accepted: DeploymentAccepted, handoff: DeploymentHandoff) {
  await page.getByRole("button", { name: "Start observing" }).click();
  await expect.poll(async () => {
    const state = await page.getByTestId("deployment-state").allTextContents();
    if (state[0] === "ACTIVE" || state[0] === "FAILED" || state[0] === "RETIRED") return state[0];
    const resume = page.getByRole("button", { name: "Resume observation", exact: true });
    if (await resume.isVisible()) await resume.click();
    return state[0] ?? "pending";
  }, { timeout: 270_000, intervals: [500, 1000, 2500] }).toBe("ACTIVE");
  await expect(page.getByTestId("deployment-route-verification")).toHaveText("Matching active SQL route");
  const SQLResponse = page.waitForResponse(response => response.status() === 200 &&
    new URL(response.url()).pathname === `${api}/endpoints/${endpoint}`);
  await page.getByRole("button", { name: "Refresh SQL route evidence" }).click();
  const route = await (await SQLResponse).json() as ManagementEndpoint;
  expect(route).toMatchObject({
    deployment_id: accepted.deployment_id, generation: accepted.generation, endpoint_id: endpoint, route_state: "active",
    model_binding_id: handoff.binding.binding_id, approval_id: handoff.approval.approval_id, manifest_digest: handoff.binding.manifest_digest,
    registered_name: handoff.binding.registered_name, model_version: handoff.binding.model_version, readiness: "unknown",
  });
  await expect(page.getByTestId("deployment-gateway-verification")).toContainText("Matching Gateway discovery");
  return route;
}

async function predict(page: Page, endpoint: string, route: ManagementEndpoint) {
  const gatewayPath = `/gateway/api/v1/prediction/endpoints/${endpoint}`;
  const discoveryPromise = page.waitForResponse(response => new URL(response.url()).pathname === gatewayPath && response.status() === 200);
  await page.getByRole("link", { name: "Inspect current endpoint in Prediction Portal" }).click();
  const discovery = await (await discoveryPromise).json() as EndpointDetail;
  expect(discovery).toMatchObject({ deployment_id: route.deployment_id, generation: route.generation,
    route_revision: route.route_revision, manifest_digest: route.manifest_digest, readiness: "unknown" });
  await expect(page.getByTestId("deployment-discovery-comparison")).toContainText("Matches the reviewed deployment.");
  await page.getByTestId("portal-open-playground-cta").click();
  await expect(page.getByTestId("submit-prediction-button")).toBeEnabled();
  const predictionPromise = page.waitForResponse(response => new URL(response.url()).pathname === "/gateway/api/v1/prediction/predict" &&
    response.request().method() === "POST");
  await page.getByTestId("submit-prediction-button").click();
  const response = await predictionPromise;
  expect(response.status()).toBe(200);
  const result = await response.json() as GatewayPredictionResult;
  expect(result.provenance).toMatchObject({
    endpoint_id: endpoint, deployment_id: route.deployment_id, generation: route.generation,
    registered_model: route.registered_name, model_version: route.model_version, manifest_digest: route.manifest_digest,
  });
  await expect(page.getByTestId("deployment-prediction-comparison")).toContainText("Matches the reviewed deployment.");
}

test("B6-E2E-DEPLOYMENT: activate two approved EBM versions and requalify a new rollback generation", async ({ page }) => {
  test.setTimeout(1_000_000);
  const endpoint = fixture("DEPLOYMENT_MVP_ENDPOINT");
  const primaryText = fixture("DEPLOYMENT_MVP_PRIMARY_HANDOFF");
  const secondaryText = fixture("DEPLOYMENT_MVP_SECONDARY_HANDOFF");
  const first = parseDeploymentHandoff(primaryText);
  const second = parseDeploymentHandoff(secondaryText);
  const username = fixture("DEPLOYMENT_MVP_USER");
  const tenant = fixture("DEPLOYMENT_MVP_TENANT");
  const password = fixture("DEPLOYMENT_MVP_PASSWORD");
  if (!validEndpoint(endpoint) || !first || !second || first.binding.binding_id === second.binding.binding_id ||
      first.binding.model_version === second.binding.model_version || first.binding.registered_name !== second.binding.registered_name) {
    throw new Error("Enroll a disposable endpoint and two approved, distinguishable versions of one synthetic EBM model.");
  }

  await page.goto(workspace);
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);

  const initial = await submitRollout(page, endpoint, primaryText);
  expect(initial.generation).toBe(1);
  const initialRoute = await activeRoute(page, endpoint, initial, first);
  await predict(page, endpoint, initialRoute);

  const replacement = await submitRollout(page, endpoint, secondaryText);
  expect(replacement.deployment_id).not.toBe(initial.deployment_id);
  expect(replacement.generation).toBeGreaterThan(initial.generation);
  const replacementRoute = await activeRoute(page, endpoint, replacement, second);
  await predict(page, endpoint, replacementRoute);

  await openDeploymentWorkspace(page);
  await page.getByRole("link", { name: "Logical endpoints", exact: true }).click();
  await page.getByRole("link", { name: endpoint, exact: true }).click();
  const initialLink = page.getByRole("link", { name: `${initial.generation} · ${initial.deployment_id}`, exact: true });
  await expect.poll(async () => {
    const historicalRow = page.getByRole("row").filter({ has: initialLink });
    const text = (await historicalRow.allTextContents())[0];
    if (text?.includes("RETIRED") && text.includes("Released")) return true;
    await page.getByRole("button", { name: "Refresh assignment and history" }).click();
    return false;
  }, { timeout: 100_000, intervals: [500, 2000] }).toBe(true);
  const exactPromise = page.waitForResponse(response => response.status() === 200 &&
    new URL(response.url()).pathname === `${api}/${initial.deployment_id}`);
  await initialLink.click();
  const historical = await (await exactPromise).json() as DeploymentDetail;
  expect(historical).toMatchObject({ endpoint_id: endpoint, generation: initial.generation, model_binding_id: first.binding.binding_id,
    approval_id: first.approval.approval_id, state: "RETIRED" });
  await page.getByRole("button", { name: "Use this generation as rollback target" }).click();
  await page.getByRole("button", { name: "Review rollback", exact: true }).click();
  const rollback = await confirmAdmission(page, `${api}/${initial.deployment_id}/rollback`);
  expect(new Set([initial.deployment_id, replacement.deployment_id, rollback.deployment_id]).size).toBe(3);
  expect(rollback.generation).toBeGreaterThan(replacement.generation);
  const rollbackRoute = await activeRoute(page, endpoint, rollback, first);
  expect(rollbackRoute.route_revision).toBeGreaterThan(replacementRoute.route_revision);
  await predict(page, endpoint, rollbackRoute);
});
