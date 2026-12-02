/**
 * FE-PR06 Model Service Portal real-HTTP browser acceptance suite (B1).
 *
 * Exercises the production Model Service Portal flows against real Management and
 * Prediction Gateway services through the same-origin Web reverse proxy (`PLAYWRIGHT_BASE_URL`).
 * Zero `page.route()` success mocks, zero fabricated responses.
 *
 * Keeps MLP regression (`B1-E2E-MLP`) and EBM MVP acceptance (`B1-E2E-EBM`) as distinct
 * tests so an absent `PORTAL_EBM_ENDPOINT_ID` fixture is never reported as EBM acceptance.
 * Set `PORTAL_REQUIRE_EBM=1` for formal EBM MVP qualification (fails closed if unset).
 */

import { expect, test, type Page } from "@playwright/test";

const TENANT_A = process.env["SPIKE_TENANT_A"] ?? "tenant-alpha";
const PREDICTOR_USER = process.env["SPIKE_PREDICTOR_USER"] ?? "alpha_predictor";
const TRAINER_USER = process.env["SPIKE_TRAINER_USER"] ?? "alpha_trainer";
const PASSWORD = process.env["SPIKE_PASSWORD"] ?? "";
const COMPLETE_ENDPOINT_ID = process.env["SPIKE_COMPLETE_ENDPOINT_ID"] ?? "synthetic-mlp";
const INCOMPLETE_ENDPOINT_ID = process.env["SPIKE_INCOMPLETE_ENDPOINT_ID"] ?? "legacy-incomplete";
const EBM_ENDPOINT_ID = process.env["PORTAL_EBM_ENDPOINT_ID"] ?? "";
const REQUIRE_EBM = process.env["PORTAL_REQUIRE_EBM"] === "1";

async function signIn(page: Page, tenant: string, username: string, password: string): Promise<void> {
  await expect(page.getByTestId("sign-in-button")).toBeEnabled();
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);
}

test.describe("FE-PR06 Model Service Portal Real-HTTP Acceptance", () => {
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
    await page.getByTestId("sign-out-button").click();
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();

    await page.goto(`/portal/endpoints/${COMPLETE_ENDPOINT_ID}/playground`);
    await signIn(page, TENANT_A, TRAINER_USER, PASSWORD);
    await expect(page.getByTestId("forbidden-state")).toBeVisible();
    await expect(page.getByTestId("portal-endpoint-playground-page")).toHaveCount(0);
  });

  test("B1-E2E-EBM: real deployed EBM endpoint tensor summary, validated Raw JSON submission, EBM neural output, and provenance", async ({
    page,
  }) => {
    if (!PASSWORD) {
      throw new Error("SPIKE_PASSWORD environment variable must be set");
    }
    if (!EBM_ENDPOINT_ID) {
      if (REQUIRE_EBM) {
        throw new Error(
          "PORTAL_EBM_ENDPOINT_ID is required when PORTAL_REQUIRE_EBM=1 for formal EBM MVP acceptance.",
        );
      }
      test.skip(true, "PORTAL_EBM_ENDPOINT_ID is not provisioned; EBM acceptance NOT RUN.");
    }

    await page.goto(`/portal/endpoints/${EBM_ENDPOINT_ID}/playground`);
    await signIn(page, TENANT_A, PREDICTOR_USER, PASSWORD);
    await expect(page.getByTestId("portal-endpoint-playground-page")).toBeVisible();
    await expect(page.getByTestId("playground-tensor-summary")).toContainText("[7, 4, 9, 31]");
    await expect(page.getByTestId("raw-json-editor")).toBeVisible();
    await expect(page.getByTestId("validation-status")).toContainText("valid");
    await page.getByTestId("submit-prediction-button").click();
    await expect(page.getByTestId("ebm-output-0")).toBeVisible();
    await expect(page.getByTestId("provenance-endpoint-id")).toHaveText(EBM_ENDPOINT_ID);
  });
});
