/**
 * Real HTTP & Browser Integration Spike Playwright E2E Suite (FE03-T10 / Playbook S02–S08).
 *
 * Uses 100% real HTTP requests through the configured same-origin Web reverse proxy
 * (`PLAYWRIGHT_BASE_URL`). Zero `page.route()` success mocks, zero HAR replay, zero fake responses.
 *
 * Strict acceptance mode (`SPIKE_STRICT_ACCEPTANCE=1`, default in Compose runner) fails closed
 * when any mandatory fixture input is missing and forbids skipping S07 or incomplete-contract checks.
 */

import { expect, test, type Page } from "@playwright/test";

const STRICT_ACCEPTANCE = process.env["SPIKE_STRICT_ACCEPTANCE"] === "1";
const TENANT_A = process.env["SPIKE_TENANT_A"] ?? "tenant-alpha";
const TENANT_B = process.env["SPIKE_TENANT_B"] ?? "tenant-beta";
const PREDICTOR_USER = process.env["SPIKE_PREDICTOR_USER"] ?? "alpha_predictor";
const TRAINER_USER = process.env["SPIKE_TRAINER_USER"] ?? "alpha_trainer";
const TENANT_B_USER = process.env["SPIKE_TENANT_B_USER"] ?? "beta_predictor";
const PASSWORD = process.env["SPIKE_PASSWORD"] ?? "";
const COMPLETE_ENDPOINT_ID = process.env["SPIKE_COMPLETE_ENDPOINT_ID"] ?? "synthetic-mlp";
const COMPLETE_DEPLOYMENT_ID = process.env["SPIKE_COMPLETE_DEPLOYMENT_ID"] ?? "";
const COMPLETE_GENERATION = process.env["SPIKE_COMPLETE_GENERATION"] ?? "";
const INCOMPLETE_ENDPOINT_ID = process.env["SPIKE_INCOMPLETE_ENDPOINT_ID"] ?? "legacy-incomplete";
const NONTERMINAL_JOB_ID = process.env["SPIKE_TRAINING_JOB_ID"] ?? "";
const EXPECTED_DATASET_ID = process.env["SPIKE_DATASET_ID"] ?? "dataset-demo";
const TRIGGER_WORKER_URL = process.env["SPIKE_TRIGGER_WORKER_URL"] ?? "";

const NONTERMINAL_STATES = new Set([
  "ACCEPTED",
  "QUEUED",
  "RUNNING",
  "RETRY_WAIT",
  "CANCEL_REQUESTED",
  "NEEDS_RECONCILIATION",
]);

function requireMandatoryEnv(): void {
  const missing: string[] = [];
  if (!PASSWORD) missing.push("SPIKE_PASSWORD");
  if (!COMPLETE_ENDPOINT_ID) missing.push("SPIKE_COMPLETE_ENDPOINT_ID");
  if (!INCOMPLETE_ENDPOINT_ID) missing.push("SPIKE_INCOMPLETE_ENDPOINT_ID");
  if (STRICT_ACCEPTANCE) {
    if (!NONTERMINAL_JOB_ID) missing.push("SPIKE_TRAINING_JOB_ID");
    if (!COMPLETE_DEPLOYMENT_ID) missing.push("SPIKE_COMPLETE_DEPLOYMENT_ID");
    if (!COMPLETE_GENERATION) missing.push("SPIKE_COMPLETE_GENERATION");
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing mandatory FE-PR03 acceptance environment variable(s): ${missing.join(", ")}`,
    );
  }
}

async function signIn(page: Page, tenant: string, username: string, password: string): Promise<void> {
  await expect(page.getByTestId("sign-in-button")).toBeEnabled();
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);
}

async function assertZeroPersistentStorage(page: Page): Promise<void> {
  const storage = await page.evaluate(() => ({
    local: window.localStorage.length,
    session: window.sessionStorage.length,
    cookies: document.cookie,
  }));
  expect(storage).toEqual({ local: 0, session: 0, cookies: "" });
}

test.describe("FE-PR03 Real HTTP & Browser Integration Spike (S02–S08)", () => {
  test("S02: verifies dual-service platform info, OpenAPI, health probes, and unknown API 404 through Web origin", async ({
    request,
    baseURL,
  }) => {
    const mgmtInfo = await request.get(`${baseURL}/mgmt/api/v1/platform/info`);
    expect(mgmtInfo.status()).toBe(200);
    expect(mgmtInfo.headers()["x-request-id"]).toBeTruthy();
    const mgmtBody = await mgmtInfo.json();
    expect(mgmtBody.service).toBe("management");
    expect(mgmtBody.openapi_url).toBe("/mgmt/openapi.json");
    expect(mgmtBody.swagger_url).toBe("/mgmt/docs");
    expect(mgmtBody.redoc_url).toBe("/mgmt/redoc");
    expect(mgmtBody.capabilities_url).toBe("/mgmt/api/v1/platform/capabilities");
    expect(mgmtBody.identity).toEqual({
      login_url: "/mgmt/api/v1/identity/login",
      me_url: "/mgmt/api/v1/identity/me",
      logout_url: "/mgmt/api/v1/identity/logout",
    });

    const gwInfo = await request.get(`${baseURL}/gateway/api/v1/platform/info`);
    expect(gwInfo.status()).toBe(200);
    expect(gwInfo.headers()["x-request-id"]).toBeTruthy();
    const gwBody = await gwInfo.json();
    expect(gwBody.service).toBe("prediction-gateway");
    expect(gwBody.openapi_url).toBe("/gateway/openapi.json");
    expect(gwBody.swagger_url).toBe("/gateway/docs");
    expect(gwBody.redoc_url).toBe("/gateway/redoc");
    expect(gwBody.capabilities_url).toBe("/gateway/api/v1/platform/capabilities");
    expect(gwBody.identity).toEqual({
      login_url: "/mgmt/api/v1/identity/login",
      me_url: "/mgmt/api/v1/identity/me",
      logout_url: "/mgmt/api/v1/identity/logout",
    });

    // OpenAPI 3.1.x role verification (non-swapped service schemas) + liveness & readiness probes
    const mgmtOaRes = await request.get(`${baseURL}/mgmt/openapi.json`);
    expect(mgmtOaRes.status()).toBe(200);
    const mgmtOa = await mgmtOaRes.json();
    expect(String(mgmtOa.openapi)).toMatch(/^3\.1\./);
    expect(mgmtOa.paths).toHaveProperty("/api/v1/training/jobs");
    expect(mgmtOa.paths).not.toHaveProperty("/api/v1/prediction/predict");

    const gwOaRes = await request.get(`${baseURL}/gateway/openapi.json`);
    expect(gwOaRes.status()).toBe(200);
    const gwOa = await gwOaRes.json();
    expect(String(gwOa.openapi)).toMatch(/^3\.1\./);
    expect(gwOa.paths).toHaveProperty("/api/v1/prediction/predict");
    expect(gwOa.paths).not.toHaveProperty("/api/v1/training/jobs");

    for (const prefix of ["/mgmt", "/gateway"]) {
      const live = await request.get(`${baseURL}${prefix}/health/live`);
      expect(live.status()).toBe(200);

      const ready = await request.get(`${baseURL}${prefix}/health/ready`);
      expect(ready.status()).toBe(200);
    }

    // Unknown API routes must return JSON 404, never SPA index.html
    for (const bad of ["/mgmt/unknown", "/gateway/unknown", "/api/v1/platform/info"]) {
      const res = await request.get(`${baseURL}${bad}`);
      expect(res.status()).toBe(404);
      expect(res.headers()["content-type"]).toContain("application/json");
    }
  });

  test("S03–S06 & S08: prediction-only login, capabilities, endpoint contract/schema editing, real inference & provenance, incomplete legacy contract, logout 204, account switch, reload & returnTo", async ({
    page,
    baseURL,
  }) => {
    requireMandatoryEnv();
    const targetOrigin = new URL(baseURL!).origin;
    const unapprovedOrigins: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on("request", (req) => {
      const url = req.url();
      if (!url.startsWith("data:") && new URL(url).origin !== targetOrigin) {
        unapprovedOrigins.push(url);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        // Chromium logs expected negative-test HTTP 403/404 responses as console errors.
        if (
          text.includes("status of 403 (Forbidden)") ||
          text.includes("status of 404 (Not Found)")
        ) {
          return;
        }
        consoleErrors.push(text);
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    // S08 / FE03-V38: Deep-link unauthenticated to an allowlisted spike route
    await page.goto(`/spike?endpoint=${COMPLETE_ENDPOINT_ID}`);
    await expect(page.getByTestId("pending-return-to")).toHaveText(
      `/spike?endpoint=${COMPLETE_ENDPOINT_ID}`,
    );
    await page.getByTestId("login-diagnostics-toggle").click();
    await expect(page.getByTestId("identity-management")).toHaveText("management");
    await expect(page.getByTestId("identity-prediction-gateway")).toHaveText("prediction-gateway");
    await assertZeroPersistentStorage(page);

    // S03 & S04: Sign in as prediction-only actor (no Management business permissions)
    await signIn(page, TENANT_A, PREDICTOR_USER, PASSWORD);
    await expect(page.getByTestId("restored-route")).toHaveText(
      `/spike?endpoint=${COMPLETE_ENDPOINT_ID}`,
    );
    await expect(page.getByTestId("capabilities-management-status")).toHaveText("Status: empty");
    await expect(page.getByTestId("capabilities-prediction-status")).toHaveText("Status: available");

    // Management datasets list returns 403 -> displayed as Restricted while preserving session
    await expect(page.getByTestId("datasets-error")).toContainText("HTTP 403");
    await page.getByTestId("account-menu-trigger").click();
    await page.getByTestId("account-session-details-toggle").click();
    await expect(page.getByTestId("session-status")).toContainText("authenticated");
    await page.keyboard.press("Escape");

    // S05: Endpoint list shows both complete and incomplete contracts with readiness=unknown
    await expect(page.getByTestId("endpoints-list")).toContainText(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("endpoints-list")).toContainText(INCOMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("endpoints-list")).toContainText("readiness: unknown");

    // Restored deep-link automatically re-read endpoint detail WITHOUT auto-submitting prediction
    await expect(page.getByTestId("detail-endpoint-id")).toHaveText(COMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("detail-contract-status")).toHaveText("complete");
    await expect(page.getByTestId("prediction-result-panel")).toHaveCount(0);

    // FE03-V19 / V20 / V23: Structured form edits update shared draft & reject out-of-range values
    await expect(page.getByTestId("structured-form-view")).toBeVisible();
    await page.getByTestId("input-0-sensor_a").fill("250");
    await expect(page.getByTestId("validation-status")).toContainText("invalid");
    await expect(page.getByTestId("submit-prediction-button")).toBeDisabled();

    // Fix value back into valid [-100, 100] range and confirm shared Raw JSON draft stays synchronized
    await page.getByTestId("input-0-sensor_a").fill("0.85");
    await page.getByTestId("input-0-sensor_b").fill("0.75");
    await expect(page.getByTestId("validation-status")).toContainText("valid");
    await page.getByTestId("mode-json-button").click();
    await expect(page.getByTestId("raw-json-editor")).toContainText("0.85");
    await page.getByTestId("mode-form-button").click();

    // S06: Explicit user submission executes REAL model inference through Web proxy -> Gateway -> Serving
    await expect(page.getByTestId("submit-prediction-button")).toBeEnabled();
    await page.getByTestId("submit-prediction-button").click();
    await expect(page.getByTestId("prediction-result-panel")).toBeVisible();
    await expect(page.getByTestId("prediction-result-panel")).toContainText("HTTP 200");
    await expect(page.getByTestId("provenance-endpoint-id")).toHaveText(COMPLETE_ENDPOINT_ID);
    if (COMPLETE_DEPLOYMENT_ID) {
      await expect(page.getByTestId("provenance-deployment")).toContainText(COMPLETE_DEPLOYMENT_ID);
    }
    if (COMPLETE_GENERATION) {
      await expect(page.getByTestId("provenance-deployment")).toContainText(
        `gen ${COMPLETE_GENERATION}`,
      );
    }
    await expect(page.getByTestId("prediction-request-id")).not.toHaveText("none");
    const outputJson = await page.getByTestId("prediction-outputs-json").textContent();
    const predictions = JSON.parse(outputJson ?? "[]");
    expect(Array.isArray(predictions)).toBe(true);
    expect(predictions).toHaveLength(1);
    expect(predictions[0]).toHaveProperty("class_id");
    expect(predictions[0]).toHaveProperty("score_kind", "uncalibrated_softmax");

    // S05 / FE03-V17 (Mandatory — never skipped): Inspect incomplete legacy contract -> visible, submission disabled
    const incompleteSelect = page.getByTestId(`select-endpoint-${INCOMPLETE_ENDPOINT_ID}`);
    await expect(incompleteSelect).toBeVisible();
    await incompleteSelect.click();
    await expect(page.getByTestId("detail-endpoint-id")).toHaveText(INCOMPLETE_ENDPOINT_ID);
    await expect(page.getByTestId("detail-contract-status")).toHaveText("incomplete");
    await expect(page.getByTestId("incomplete-contract-notice")).toBeVisible();
    await expect(page.getByTestId("submit-prediction-button")).toHaveCount(0);
    // Switching endpoint cleanly cleared prior endpoint's prediction result panel (F04-B)
    await expect(page.getByTestId("prediction-result-panel")).toHaveCount(0);

    await assertZeroPersistentStorage(page);

    // S08: Sign out (HTTP 204) clears workspace and capabilities
    await page.getByTestId("account-menu-trigger").click();
    await page.getByTestId("sign-out-button").click();
    await expect(page.getByTestId("unauthenticated-shell")).toBeVisible();
    await page.getByTestId("login-diagnostics-toggle").click();
    await expect(page.getByTestId("session-status")).toContainText("anonymous");
    await expect(page.getByTestId("session-logout-outcome")).toHaveText("revoked");
    await expect(page.getByTestId("integration-spike-workspace")).toHaveCount(0);

    // S03 / FE03-V13 / V37: Sign in as Tenant B -> Tenant A endpoints are invisible (empty list + 404 lookup)
    await signIn(page, TENANT_B, TENANT_B_USER, PASSWORD);
    await expect(page.getByTestId("endpoints-status")).toContainText("Empty");
    await page.getByTestId("manual-endpoint-input").fill(COMPLETE_ENDPOINT_ID);
    await page.getByTestId("manual-endpoint-submit").click();
    await expect(page.getByTestId("endpoint-detail-error")).toContainText("HTTP 404");
    await expect(page.getByTestId("prediction-result-panel")).toHaveCount(0);

    // S08 / FE03-V38: Full page reload loses volatile memory-only session
    await page.reload();
    await expect(page.getByTestId("login-form")).toBeVisible();
    await page.getByTestId("login-diagnostics-toggle").click();
    await expect(page.getByTestId("session-status")).toContainText("anonymous");
    await assertZeroPersistentStorage(page);

    expect(unapprovedOrigins).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("S07: trainer observes real Management datasets and real nonterminal-to-terminal Training Job progression without cancelling backend job", async ({
    page,
    request,
  }) => {
    requireMandatoryEnv();
    if (!NONTERMINAL_JOB_ID) {
      throw new Error(
        "SPIKE_TRAINING_JOB_ID must be provided for mandatory S07 nonterminal-to-terminal observation (skipping is forbidden).",
      );
    }

    const cancelRequests: string[] = [];
    page.on("request", (req) => {
      const pathname = new URL(req.url()).pathname;
      if (pathname.includes("/training/jobs/") && pathname.endsWith("/cancel")) {
        cancelRequests.push(`${req.method()} ${req.url()}`);
      }
    });

    await page.goto("/spike");
    await page.getByTestId("login-diagnostics-toggle").click();
    await expect(page.getByTestId("identity-management")).toBeVisible();
    await expect(page.getByTestId("identity-management")).toHaveText("management");
    await signIn(page, TENANT_A, TRAINER_USER, PASSWORD);
    await expect(page.getByTestId("integration-spike-workspace")).toBeVisible();

    // S05: Real Management Datasets list
    await expect(page.getByTestId("datasets-list")).toContainText(EXPECTED_DATASET_ID);

    // S07: Select real nonterminal training job
    await page.getByTestId(`select-job-${NONTERMINAL_JOB_ID}`).click();
    await expect(page.getByTestId("job-id")).toHaveText(NONTERMINAL_JOB_ID);
    const initialState = (await page.getByTestId("job-state").textContent())?.trim() ?? "";
    expect(NONTERMINAL_STATES.has(initialState)).toBe(true);
    const initialRevision = Number((await page.getByTestId("job-revision").textContent())?.trim());
    expect(Number.isInteger(initialRevision)).toBe(true);

    // FE03-V34 / F06-A: Stop observing cancels local reads only and NEVER calls backend /cancel
    await page.getByTestId("stop-polling-button").click();
    await expect(page.getByTestId("polling-status")).toContainText("stopped (user_stopped)");
    await page.waitForTimeout(250);
    expect(cancelRequests).toEqual([]);

    await page.getByTestId("resume-polling-button").click();
    await expect(page.getByTestId("polling-status")).toContainText("polling");

    // Coordinate real worker execution if harness exposes a loopback trigger hook
    if (TRIGGER_WORKER_URL) {
      const triggerRes = await request.post(TRIGGER_WORKER_URL);
      expect(triggerRes.status()).toBe(200);
    }

    // Observe real progression to terminal SUCCEEDED + revision advancement + registered model_binding_id
    await expect(page.getByTestId("job-state")).toHaveText("SUCCEEDED", { timeout: 90_000 });
    await expect(page.getByTestId("polling-status")).toContainText("stopped (terminal_state)");
    await expect(page.getByTestId("job-binding-id")).not.toContainText("none");

    const finalRevision = Number((await page.getByTestId("job-revision").textContent())?.trim());
    expect(finalRevision).toBeGreaterThan(initialRevision);

    const timelineItems = await page.getByTestId("job-timeline").locator("li").count();
    expect(timelineItems).toBeGreaterThanOrEqual(2);
    expect(cancelRequests).toEqual([]);
  });

  test("FE03-V29 / V30 / V36: isolated negative HTTP checks (422 invalid input, 413 oversized payload, 401 revoked token) bypassing UI gate", async ({
    request,
    baseURL,
  }) => {
    requireMandatoryEnv();

    // Login as predictor
    const loginRes = await request.post(`${baseURL}/mgmt/api/v1/identity/login`, {
      data: { tenant_id: TENANT_A, username: PREDICTOR_USER, password: PASSWORD },
    });
    expect(loginRes.status()).toBe(200);
    const { access_token: token } = await loginRes.json();
    const authHeaders = { Authorization: `Bearer ${token}` };

    // 422 invalid prediction payload (out-of-range sensor value bypassing UI validation)
    const bad422 = await request.post(`${baseURL}/gateway/api/v1/prediction/predict`, {
      headers: authHeaders,
      data: {
        endpoint_id: COMPLETE_ENDPOINT_ID,
        schema_version: "1",
        instances: [{ features: { sensor_a: 9999, sensor_b: 0.1 } }],
      },
    });
    expect(bad422.status()).toBe(422);
    expect(bad422.headers()["x-request-id"]).toBeTruthy();

    // 413 oversized payload (> 8 MiB) rejected at reverse proxy
    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1024, "a");
    const bad413 = await request.post(`${baseURL}/gateway/api/v1/prediction/predict`, {
      headers: { ...authHeaders, "Content-Type": "application/json" },
      data: oversized,
    });
    expect(bad413.status()).toBe(413);

    // 403 unauthorized Management dataset read for prediction-only actor
    const bad403 = await request.get(`${baseURL}/mgmt/api/v1/datasets`, { headers: authHeaders });
    expect(bad403.status()).toBe(403);

    // Logout 204 -> revoked token rejected with 401 across both services
    const logoutRes = await request.post(`${baseURL}/mgmt/api/v1/identity/logout`, {
      headers: authHeaders,
    });
    expect(logoutRes.status()).toBe(204);

    const revokedMgmt = await request.get(`${baseURL}/mgmt/api/v1/identity/me`, {
      headers: authHeaders,
    });
    expect(revokedMgmt.status()).toBe(401);

    const revokedGw = await request.get(`${baseURL}/gateway/api/v1/prediction/endpoints`, {
      headers: authHeaders,
    });
    expect(revokedGw.status()).toBe(401);
  });
});
