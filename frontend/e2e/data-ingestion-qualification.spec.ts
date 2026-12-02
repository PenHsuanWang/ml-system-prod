/**
 * FE-PR07 Formal Data Discovery & Ingestion Real-HTTP Browser Qualification Suite.
 *
 * Explicitly selected via `PLAYWRIGHT_E2E_PROFILE=ingestion-mvp`.
 * Excluded from default `m1`, `ebm-mvp`, and `all` profiles so existing M1 and EBM Portal
 * acceptance runners are never broken by unprovisioned ingestion fixtures.
 *
 * Fails closed whenever required ingestion fixture environment variables are absent;
 * never skips or reports an unprovisioned ingestion stack as passing acceptance.
 *
 * Example EBM MVP multi-source invocation (reusing C2 synthetic sources `c2-fdc:v1,c2-wafer:v1`):
 *   PLAYWRIGHT_E2E_PROFILE=ingestion-mvp \
 *   INGESTION_TENANT=<tenant> \
 *   INGESTION_USER=producer \
 *   INGESTION_PASSWORD=<password> \
 *   INGESTION_SOURCES=c2-fdc:v1,c2-wafer:v1 \
 *   npx playwright test
 */

import { expect, test, type Page } from "@playwright/test";

const TENANT = process.env["INGESTION_TENANT"] ?? "";
const USERNAME = process.env["INGESTION_USER"] ?? "";
const PASSWORD = process.env["INGESTION_PASSWORD"] ?? "";
const SOURCES_RAW = process.env["INGESTION_SOURCES"] ?? "";

interface SourceTarget {
  readonly sourceId: string;
  readonly version: string;
}

function parseSourceTargets(raw: string): readonly SourceTarget[] {
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (entries.length === 0) {
    return [];
  }
  return entries.map((entry) => {
    const parts = entry.split(":");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(
        `Invalid INGESTION_SOURCES entry '${entry}'. Expected '<source_id>:<version>' (e.g. 'c2-fdc:v1,c2-wafer:v1').`,
      );
    }
    return { sourceId: parts[0], version: parts[1] };
  });
}

async function signIn(page: Page, tenant: string, username: string, password: string): Promise<void> {
  await expect(page.getByTestId("sign-in-button")).toBeEnabled();
  await page.getByTestId("tenant-input").fill(tenant);
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill(password);
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);
}

test.describe("FE-PR07 Data Discovery & Ingestion Real-HTTP Qualification", () => {
  test("B2-E2E-INGESTION: approved source discovery, explicit submission, bounded observation to PUBLISHED, published result readback, and immutable snapshot handoff", async ({
    page,
  }) => {
    const missing: string[] = [];
    if (!TENANT) missing.push("INGESTION_TENANT");
    if (!USERNAME) missing.push("INGESTION_USER");
    if (!PASSWORD) missing.push("INGESTION_PASSWORD");
    if (!SOURCES_RAW) missing.push("INGESTION_SOURCES");
    if (missing.length > 0) {
      throw new Error(
        `Missing mandatory FE-PR07 ingestion qualification environment variable(s): ${missing.join(", ")} (fail-closed; skipping is forbidden).`,
      );
    }

    const targets = parseSourceTargets(SOURCES_RAW);
    if (targets.length === 0) {
      throw new Error("INGESTION_SOURCES must specify at least one '<source_id>:<version>' pair.");
    }

    await page.goto("/studio/sources");
    await signIn(page, TENANT, USERNAME, PASSWORD);

    for (const target of targets) {
      await page.goto("/studio/sources");
      await expect(page.getByTestId("approved-sources-page")).toBeVisible();
      await expect(page.getByTestId("approved-sources-table")).toBeVisible();

      const selectButton = page.getByTestId(
        `select-source-${target.sourceId}-${target.version}`,
      );
      await expect(selectButton).toBeVisible();
      await selectButton.click();

      await expect(page.getByTestId("source-inspection-panel")).toBeVisible();
      await expect(page.getByTestId("inspect-source-id")).toHaveText(target.sourceId);
      await expect(page.getByTestId("inspect-source-version")).toHaveText(target.version);
      await expect(page.getByTestId("ingestion-submit-button")).toBeEnabled();
      await page.getByTestId("ingestion-submit-button").click();

      // HTTP 202 durable admission
      await expect(page.getByTestId("ingestion-submit-admitted")).toBeVisible();
      const jobId = (await page.getByTestId("admitted-job-id").textContent())?.trim() ?? "";
      expect(jobId.length).toBeGreaterThan(0);

      // Navigate to Job Detail & observe to PUBLISHED
      await page.getByTestId("admitted-inspect-job-link").click();
      await expect(page.getByTestId("ingestion-job-detail-page")).toBeVisible();
      const startObs = page.getByTestId("ingestion-start-observing");
      if (await startObs.isVisible()) {
        await startObs.click();
      }

      // Wait for authoritative PUBLISHED state and publication gate result
      await expect(page.getByTestId("job-detail-state-badge")).toContainText("PUBLISHED", {
        timeout: 45_000,
      });
      await expect(page.getByTestId("job-result-published")).toBeVisible();
      const snapshotId =
        (await page.getByTestId("result-snapshot-id").textContent())?.trim() ?? "";
      const manifestDigest =
        (await page.getByTestId("result-manifest-digest").textContent())?.trim() ?? "";
      expect(snapshotId.length).toBeGreaterThan(0);
      expect(manifestDigest.length).toBeGreaterThan(0);

      // Open immutable Raw Snapshot Detail & verify exact Dataset Workspace handoff
      await page.getByTestId("job-result-open-snapshot-link").click();
      await expect(page.getByTestId("raw-snapshot-detail-page")).toBeVisible();
      await expect(page.getByTestId("snapshot-detail-id")).toHaveText(snapshotId);
      await expect(page.getByTestId("snapshot-manifest-digest")).toHaveText(manifestDigest);
      await expect(page.getByTestId("snapshot-handoff-json")).toContainText(snapshotId);
      await expect(page.getByTestId("snapshot-handoff-json")).toContainText(manifestDigest);
    }
  });
});
