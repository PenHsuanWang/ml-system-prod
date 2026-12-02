/**
 * FE-PR04 Application Shell real-HTTP browser smoke tests (FE04-T07).
 *
 * Exercises Application Shell navigation, workspace switching under a single shared session,
 * capability-aware route guards, browser back/forward, refresh, planned/not-found routes,
 * and deep-link restoration against real backend services through the same-origin Web proxy.
 */

import { expect, test, type Page } from "@playwright/test";

const TENANT_A = process.env["SPIKE_TENANT_A"] ?? "tenant-alpha";
const PREDICTOR_USER = process.env["SPIKE_PREDICTOR_USER"] ?? "alpha_predictor";
const TRAINER_USER = process.env["SPIKE_TRAINER_USER"] ?? "alpha_trainer";
const PASSWORD = process.env["SPIKE_PASSWORD"] ?? "";
const COMPLETE_ENDPOINT_ID = process.env["SPIKE_COMPLETE_ENDPOINT_ID"] ?? "synthetic-mlp";

async function signIn(page: Page, tenant: string, username: string, password: string): Promise<void> {
  await expect(page.getByTestId("sign-in-button")).toBeEnabled();
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);
}

test.describe("FE-PR04 Application Shell Browser Smoke", () => {
  test("FE04-SHELL: deep-link restore, workspace switching under one session, back/forward, planned & not-found routes, and restricted route guard", async ({
    page,
  }) => {
    if (!PASSWORD) {
      throw new Error("SPIKE_PASSWORD environment variable must be set");
    }

    // 1. Unauthenticated deep-link to Portal endpoint detail captures returnTo safely
    await page.goto(`/portal/endpoints/${COMPLETE_ENDPOINT_ID}`);
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();
    await expect(page.getByTestId("pending-return-to")).toHaveText(
      `/portal/endpoints/${COMPLETE_ENDPOINT_ID}`,
    );

    // 2. Sign in as prediction-only user -> restores Portal endpoint detail directly
    await signIn(page, TENANT_A, PREDICTOR_USER, PASSWORD);
    await expect(page.getByTestId("app-shell")).toBeVisible();
    await expect(page.getByTestId("portal-endpoint-detail-page")).toBeVisible();
    await expect(page.getByTestId("detail-endpoint-id")).toHaveText(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("app-breadcrumb")).toContainText("Model Service Portal");
    await expect(page.getByTestId("app-breadcrumb")).toContainText(COMPLETE_ENDPOINT_ID);

    const sessionBeforeSwitch = await page.getByTestId("session-status").textContent();

    // 3. Switch across all three workspaces under the SAME session epoch (no re-login)
    await page.getByTestId("workspace-tab-portal").click();
    await expect(page.getByTestId("portal-catalog-page")).toBeVisible();
    await expect(page.getByTestId("portal-endpoints-table")).toContainText(COMPLETE_ENDPOINT_ID);

    await page.getByTestId("workspace-tab-operations").click();
    await expect(page.getByTestId("platform-operations-page")).toBeVisible();
    await expect(page.getByTestId("capabilities-management-status")).toHaveText("Status: empty");
    await expect(page.getByTestId("capabilities-prediction-status")).toHaveText("Status: available");

    await page.getByTestId("workspace-tab-studio").click();
    await expect(page.getByTestId("lifecycle-overview-page")).toBeVisible();
    await expect(page.getByTestId("session-status")).toHaveText(sessionBeforeSwitch!);

    // 4. Browser Back / Forward navigation works predictably
    await page.goBack();
    await expect(page.getByTestId("platform-operations-page")).toBeVisible();
    await page.goForward();
    await expect(page.getByTestId("lifecycle-overview-page")).toBeVisible();

    // 5. Planned M3 route & unknown route never render fake working pages
    await page.evaluate(() => {
      window.history.pushState(null, "", "/studio/datasets");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByTestId("planned-feature-state")).toBeVisible();

    await page.evaluate(() => {
      window.history.pushState(null, "", "/unknown-shell-route");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByTestId("not-found-state")).toBeVisible();

    // 6. Sign out and sign in as Management-only trainer -> direct /portal access is blocked by route guard
    await page.getByTestId("sign-out-button").click();
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();

    await page.goto("/portal");
    await signIn(page, TENANT_A, TRAINER_USER, PASSWORD);
    await expect(page.getByTestId("forbidden-state")).toBeVisible();
    await expect(page.getByTestId("portal-catalog-page")).toHaveCount(0);

    // 7. Full browser reload drops volatile memory-only session cleanly
    await page.reload();
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();
  });
});
