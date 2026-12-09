/**
 * FE-PR06 Model Service Portal real-HTTP browser regression suite (MLP + Incomplete + RBAC).
 *
 * Selected by the default M1 acceptance profile (`PLAYWRIGHT_E2E_PROFILE=m1`) alongside
 * `integration-spike.spec.ts` and `application-shell.spec.ts`. Uses only the fixtures
 * provisioned by the M1 Compose runner with zero skipped tests and zero mocks.
 *
 * Formal EBM MVP Portal qualification lives in `frontend/e2e/ebm-portal-qualification.spec.ts`
 * under explicit profile `PLAYWRIGHT_E2E_PROFILE=ebm-mvp` (or `all`).
 */

import { expect, test, type Page } from "@playwright/test";

const TENANT_A = process.env["SPIKE_TENANT_A"] ?? "tenant-alpha";
const PREDICTOR_USER = process.env["SPIKE_PREDICTOR_USER"] ?? "alpha_predictor";
const TRAINER_USER = process.env["SPIKE_TRAINER_USER"] ?? "alpha_trainer";
const PASSWORD = process.env["SPIKE_PASSWORD"] ?? "";
const COMPLETE_ENDPOINT_ID = process.env["SPIKE_COMPLETE_ENDPOINT_ID"] ?? "synthetic-mlp";
const INCOMPLETE_ENDPOINT_ID = process.env["SPIKE_INCOMPLETE_ENDPOINT_ID"] ?? "legacy-incomplete";

async function signIn(page: Page, tenant: string, username: string, password: string): Promise<void> {
  await expect(page.getByTestId("sign-in-button")).toBeEnabled();
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);
}

test.describe("FE-PR06 Model Service Portal Real-HTTP Acceptance (MLP Profile)", () => {
  test("B1-E2E-MLP: prediction-only login -> Service Catalog -> Endpoint Detail / Contract / Guide -> dedicated Playground -> real MLP prediction & provenance -> incomplete contract -> restricted management-only check", async ({
    page,
  }) => {
    if (!PASSWORD) {
      throw new Error("SPIKE_PASSWORD environment variable must be set");
    }

    // 1. Deep-link unauthenticated to dedicated Playground route -> safe returnTo capture
    await page.goto(`/portal/endpoints/${COMPLETE_ENDPOINT_ID}/playground`);
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();
    await expect(page.getByTestId("pending-return-to")).toHaveText(
      `/portal/endpoints/${COMPLETE_ENDPOINT_ID}/playground`,
    );

    // 2. Sign in as prediction-only user -> restores dedicated Playground directly
    await signIn(page, TENANT_A, PREDICTOR_USER, PASSWORD);
    await expect(page.getByTestId("portal-endpoint-playground-page")).toBeVisible();
    await expect(page.getByTestId("playground-endpoint-context")).toContainText(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("playground-endpoint-context")).toContainText("readiness: unknown");
    await expect(page.getByTestId("prediction-response-empty")).toBeVisible();

    // 3. Navigate to Service Catalog -> verify authorized endpoint discovery & loaded-page filter
    await page.getByTestId("workspace-tab-portal").click();
    await expect(page.getByTestId("portal-catalog-page")).toBeVisible();
    await expect(page.getByTestId("portal-endpoints-table")).toContainText(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("portal-endpoints-table")).toContainText(INCOMPLETE_ENDPOINT_ID);
    await page.getByTestId("portal-catalog-search").fill(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("portal-endpoints-table")).toContainText(COMPLETE_ENDPOINT_ID);
    await page.getByTestId("portal-catalog-search").fill("");

    // 4. Open Endpoint Detail -> inspect Overview, Technical Contract, and Integration Guide tabs
    await page.getByTestId(`portal-open-${COMPLETE_ENDPOINT_ID}`).click();
    await expect(page.getByTestId("portal-endpoint-detail-page")).toBeVisible();
    await expect(page.getByTestId("detail-endpoint-id")).toHaveText(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("detail-readiness")).toContainText("unknown");

    await page.getByTestId("portal-tab-contract").click();
    await expect(page.getByTestId("technical-contract-inspector")).toBeVisible();
    await expect(page.getByTestId("contract-raw-input-schema")).toBeVisible();

    await page.getByTestId("portal-tab-integration").click();
    await expect(page.getByTestId("portal-tab-integration")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("integration-guide-panel")).toBeVisible();
    await expect(page.getByTestId("integration-predict-path")).toContainText(
      "/gateway/api/v1/prediction/predict",
    );
    await expect(page.getByTestId("integration-m2m-boundary")).toBeVisible();

    // 5. Open dedicated Playground -> validate -> explicitly submit real prediction -> inspect provenance
    await page.getByTestId("portal-tab-playground").click();
    await expect(page.getByTestId("portal-endpoint-playground-page")).toBeVisible();
    await expect(page.getByTestId("validation-status")).toContainText("valid");
    await expect(page.getByTestId("submit-prediction-button")).toBeEnabled();
    await page.getByTestId("submit-prediction-button").click();

    await expect(page.getByTestId("prediction-result-panel")).toBeVisible();
    await expect(page.getByTestId("prediction-result-panel")).toContainText("HTTP 200");
    await expect(page.getByTestId("provenance-endpoint-id")).toHaveText(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("prediction-request-id")).not.toHaveText("none");

    // 6. Inspect incomplete legacy contract -> discoverable, Playground & runnable guide snippets disabled
    await page.getByTestId("workspace-tab-portal").click();
    await page.getByTestId(`portal-open-${INCOMPLETE_ENDPOINT_ID}`).click();
    await expect(page.getByTestId("incomplete-contract-notice")).toBeVisible();
    await page.getByTestId("portal-tab-integration").click();
    await expect(page.getByTestId("integration-incomplete-contract-notice")).toBeVisible();
    await expect(page.getByTestId("integration-curl-example")).toHaveCount(0);
    await page.getByTestId("portal-tab-playground").click();
    await expect(page.getByTestId("incomplete-contract-notice")).toBeVisible();
    await expect(page.getByTestId("submit-prediction-button")).toHaveCount(0);

    // 7. Sign out & sign in as Management-only trainer -> restricted from Portal Playground
    await page.getByTestId("account-menu-trigger").click();
    await page.getByTestId("sign-out-button").click();
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();

    await page.goto(`/portal/endpoints/${COMPLETE_ENDPOINT_ID}/playground`);
    await signIn(page, TENANT_A, TRAINER_USER, PASSWORD);
    await expect(page.getByTestId("forbidden-state")).toBeVisible();
    await expect(page.getByTestId("portal-endpoint-playground-page")).toHaveCount(0);
  });
});
