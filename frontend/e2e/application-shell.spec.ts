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

async function openAccountMenu(page: Page): Promise<void> {
  const popover = page.getByTestId("account-menu-popover");
  if (!(await popover.isVisible().catch(() => false))) {
    await page.getByTestId("account-menu-trigger").click();
    await expect(popover).toBeVisible();
  }
}

async function readAuthenticatedSessionStatus(page: Page): Promise<string> {
  await openAccountMenu(page);
  const details = page.getByTestId("account-session-details");
  if (!(await details.evaluate((el) => el.hasAttribute("open")))) {
    await page.getByTestId("account-session-details-toggle").click();
  }
  const text = (await page.getByTestId("session-status").textContent()) ?? "";
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("account-menu-popover")).toHaveCount(0);
  return text;
}

async function signOutViaAccountMenu(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByTestId("sign-out-button").click();
}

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

    const sessionBeforeSwitch = await readAuthenticatedSessionStatus(page);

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
    await expect(page.getByTestId("datasets-restricted")).toBeVisible();
    expect(await readAuthenticatedSessionStatus(page)).toBe(sessionBeforeSwitch);

    // 4. Browser Back / Forward navigation works predictably
    await page.goBack();
    await expect(page.getByTestId("platform-operations-page")).toBeVisible();
    await page.goForward();
    await expect(page.getByTestId("lifecycle-overview-page")).toBeVisible();

    // 5. Planned M3 route & unknown route never render fake working pages
    await page.evaluate(() => {
      window.history.pushState(null, "", "/operations/audit");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByTestId("planned-feature-state")).toBeVisible();

    await page.evaluate(() => {
      window.history.pushState(null, "", "/unknown-shell-route");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByTestId("not-found-state")).toBeVisible();

    // 6. Finding 02: literal parameter placeholder fails closed as not_found (never undefined endpointId)
    await page.evaluate(() => {
      window.history.pushState(null, "", "/portal/endpoints/:endpointId");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByTestId("not-found-state")).toBeVisible();
    await expect(page.getByTestId("portal-endpoint-detail-page")).toHaveCount(0);

    // 7. Finding 04: Overview URL context is labeled unverified & clearing job syncs URL
    await page.evaluate(() => {
      window.history.pushState(null, "", "/studio?dataset=dataset-demo&job=job-unverified-1");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByTestId("unverified-context-badge")).toContainText(
      "Unverified URL Reference",
    );
    await page.getByTestId("clear-selected-job-button").click();
    await expect(page.getByTestId("clear-selected-job-button")).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has("job")).toBe(false);

    // 8. Sign out and verify Finding 01 & F08-A: unsafe URL (?token=secret) and prototype query
    // keys (?constructor=1) never throw and resolve cleanly to the default workspace with no query
    await signOutViaAccountMenu(page);
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();

    await page.goto("/?constructor=1");
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();
    await expect(page.getByTestId("pending-return-to")).toHaveCount(0);

    await page.goto("/portal?token=secret");
    await expect(page.getByTestId("pending-return-to")).toHaveCount(0);
    await signIn(page, TENANT_A, TRAINER_USER, PASSWORD);
    await expect(page.getByTestId("lifecycle-overview-page")).toBeVisible();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/studio");
    expect(new URL(page.url()).search).toBe("");

    // Finding 06: Management-only trainer sees Portal workspace tab disabled in switcher
    await expect(page.getByTestId("workspace-tab-portal")).toHaveAttribute("aria-disabled", "true");

    // Direct /portal navigation is still blocked by route guard
    await page.evaluate(() => {
      window.history.pushState(null, "", "/portal");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByTestId("forbidden-state")).toBeVisible();
    await expect(page.getByTestId("portal-catalog-page")).toHaveCount(0);

    // 9. Full browser reload drops volatile memory-only session cleanly
    await page.reload();
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();
  });
});
