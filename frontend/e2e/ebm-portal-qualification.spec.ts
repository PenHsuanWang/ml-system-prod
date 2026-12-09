/**
 * FE-PR06 Formal EBM MVP Portal Real-HTTP Qualification Suite (R01).
 *
 * Explicitly selected via `PLAYWRIGHT_E2E_PROFILE=ebm-mvp` (or `all`).
 * Excluded from the default M1 acceptance profile (`PLAYWRIGHT_E2E_PROFILE=m1`) so
 * unprovisioned EBM fixtures never trigger forbidden skips during strict M1 runs.
 *
 * Fails closed whenever `SPIKE_PASSWORD` or `PORTAL_EBM_ENDPOINT_ID` is absent;
 * never skips or reports an unprovisioned EBM endpoint as passing acceptance.
 */

import { expect, test, type Page } from "@playwright/test";

const TENANT_A = process.env["SPIKE_TENANT_A"] ?? "tenant-alpha";
const PREDICTOR_USER = process.env["SPIKE_PREDICTOR_USER"] ?? "alpha_predictor";
const PASSWORD = process.env["SPIKE_PASSWORD"] ?? "";
const EBM_ENDPOINT_ID = process.env["PORTAL_EBM_ENDPOINT_ID"] ?? "";

async function signIn(page: Page, tenant: string, username: string, password: string): Promise<void> {
  await expect(page.getByTestId("sign-in-button")).toBeEnabled();
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);
}

test.describe("FE-PR06 EBM MVP Portal Real-HTTP Qualification", () => {
  test("B1-E2E-EBM: real deployed EBM endpoint tensor summary, validated Raw JSON submission, EBM neural output, and provenance", async ({
    page,
  }) => {
    const missing: string[] = [];
    if (!PASSWORD) missing.push("SPIKE_PASSWORD");
    if (!EBM_ENDPOINT_ID) missing.push("PORTAL_EBM_ENDPOINT_ID");
    if (missing.length > 0) {
      throw new Error(
        `Missing mandatory EBM MVP qualification environment variable(s): ${missing.join(", ")} (fail-closed; skipping is forbidden).`,
      );
    }

    await page.goto(`/portal/endpoints/${EBM_ENDPOINT_ID}/playground`);
    await signIn(page, TENANT_A, PREDICTOR_USER, PASSWORD);
    await expect(page.getByTestId("portal-endpoint-playground-page")).toBeVisible();
    await expect(page.getByTestId("playground-tensor-summary")).toContainText("[7, 4, 9, 31]");
    await expect(page.getByTestId("raw-json-editor")).toBeVisible();
    await expect(page.getByTestId("raw-json-editor")).toHaveAttribute("aria-describedby", "prediction-request-size");
    await expect(page.getByTestId("payload-byte-counter")).toContainText("(within limit)");
    await expect(page.getByTestId("validation-status")).toContainText("valid");
    await expect(page.getByTestId("submit-prediction-button")).toBeEnabled();
    await page.getByTestId("submit-prediction-button").click();

    await expect(page.getByTestId("prediction-result-panel")).toBeVisible();
    await expect(page.getByTestId("prediction-result-panel")).toContainText("HTTP 200");
    await expect(page.getByTestId("ebm-output-0")).toBeVisible();
    await expect(page.getByTestId("provenance-endpoint-id")).toHaveText(EBM_ENDPOINT_ID);
    await expect(page.getByTestId("prediction-request-id")).not.toHaveText("none");
  });
});
