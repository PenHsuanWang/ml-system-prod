/**
 * FE-PR07 Formal Data Discovery & Ingestion Real-HTTP Browser Qualification Suite (hardened B2-F05).
 *
 * Explicitly selected via `PLAYWRIGHT_E2E_PROFILE=ingestion-mvp`.
 * Excluded from default `m1`, `ebm-mvp`, and `all` profiles so existing M1 and EBM Portal
 * acceptance runners are never broken by unprovisioned ingestion fixtures.
 *
 * Authentication & SPA navigation:
 * - Signs in ONCE on `/studio/sources` and uses authenticated SPA navigation
 *   (`nav-link-studio-sources`) between sources so volatile memory-only auth is preserved
 *   without weakening the production authentication model.
 *
 * Multi-source EBM MVP qualification:
 * - By default requires at least TWO distinct `<source_id>:<version>` targets (e.g.
 *   `INGESTION_SOURCES=c2-fdc:v1,c2-wafer:v1`) for formal EBM multi-source qualification.
 * - A general single-source smoke run is permitted ONLY when explicitly requested via
 *   `INGESTION_ALLOW_SINGLE_SOURCE_SMOKE=1` (and is never reported as full EBM multi-source
 *   qualification). Missing mandatory fixtures fail closed with zero skipped tests.
 *
 * Live Databricks governed Catalog qualification is separate from synthetic file-adapter ingestion
 * and requires an explicitly configured Databricks discovery deployment (`ML_CATALOG_ENABLED=true`).
 */

import { expect, test, type Page } from "@playwright/test";

const TENANT = process.env["INGESTION_TENANT"] ?? "";
const USERNAME = process.env["INGESTION_USER"] ?? "";
const PASSWORD = process.env["INGESTION_PASSWORD"] ?? "";
const SOURCES_RAW = process.env["INGESTION_SOURCES"] ?? "";
const ALLOW_SINGLE_SMOKE = process.env["INGESTION_ALLOW_SINGLE_SOURCE_SMOKE"] === "1";

const SHA256_HEX = /^[0-9a-f]{64}$/;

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
  const seen = new Set<string>();
  const parsed: SourceTarget[] = [];
  for (const entry of entries) {
    const parts = entry.split(":");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(
        `Invalid INGESTION_SOURCES entry '${entry}'. Expected '<source_id>:<version>' (e.g. 'c2-fdc:v1,c2-wafer:v1').`,
      );
    }
    const key = `${parts[0]}:${parts[1]}`;
    if (seen.has(key)) {
      throw new Error(
        `Duplicate INGESTION_SOURCES entry '${key}'. Formal EBM qualification requires distinct source versions.`,
      );
    }
    seen.add(key);
    parsed.push({ sourceId: parts[0], version: parts[1] });
  }
  return parsed;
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
    if (targets.length < 2 && !ALLOW_SINGLE_SMOKE) {
      throw new Error(
        "Formal EBM MVP ingestion qualification requires at least two distinct '<source_id>:<version>' pairs in INGESTION_SOURCES (e.g. 'c2-fdc:v1,c2-wafer:v1'). Set INGESTION_ALLOW_SINGLE_SOURCE_SMOKE=1 only for a non-EBM single-source smoke run.",
      );
    }

    // Bounded total timeout scaled to multi-source worker observation.
    test.setTimeout(Math.max(120_000, targets.length * 75_000));

    // Single initial navigation & volatile memory-only sign-in (never full-reloaded between sources).
    await page.goto("/studio/sources");
    await signIn(page, TENANT, USERNAME, PASSWORD);

    const observedJobIds = new Set<string>();
    const observedSnapshotIds = new Set<string>();

    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;

      // Navigate back to Approved Data Sources via authenticated SPA sidebar link for subsequent sources.
      if (i > 0) {
        await expect(page.getByTestId("nav-link-studio-sources")).toBeVisible();
        await page.getByTestId("nav-link-studio-sources").click();
      }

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

      // UX-PR05 three-step wizard: Step 1 (Configure) -> Step 2 (Review) -> Step 3 (Submit & Observe)
      await expect(page.getByTestId("ingestion-step-configure")).toBeVisible();
      await page.getByTestId("ingestion-wizard-next").click();
      await expect(page.getByTestId("ingestion-step-review")).toBeVisible();
      await expect(page.getByTestId("ingestion-request-preview")).toBeVisible();
      await page.getByTestId("ingestion-wizard-next").click();
      await expect(page.getByTestId("ingestion-step-submit")).toBeVisible();

      await expect(page.getByTestId("ingestion-submit-button")).toBeEnabled();
      await page.getByTestId("ingestion-submit-button").click();

      // HTTP 202 durable admission
      await expect(page.getByTestId("ingestion-submit-admitted")).toBeVisible();
      const jobId = (await page.getByTestId("admitted-job-id").textContent())?.trim() ?? "";
      expect(jobId.length).toBeGreaterThan(0);
      expect(observedJobIds.has(jobId)).toBe(false);
      observedJobIds.add(jobId);

      // Navigate via SPA link to Job Detail and wait for authoritative job detail readiness first
      await page.getByTestId("admitted-inspect-job-link").click();
      await expect(page.getByTestId("ingestion-job-detail-page")).toBeVisible();
      await expect(page.getByTestId("job-detail-layout")).toBeVisible();
      await expect(page.getByTestId("job-detail-terminality-badge")).toBeVisible();

      // Start bounded observation only after authoritative detail is loaded and confirms non-terminal
      const terminalityText =
        (await page.getByTestId("job-detail-terminality-badge").textContent()) ?? "";
      if (!terminalityText.includes("Terminal")) {
        const startObs = page.getByTestId("ingestion-start-observing");
        await expect(startObs).toBeVisible();
        await startObs.click();
      }

      // Bounded per-source wait for authoritative PUBLISHED state and publication gate result
      await expect(page.getByTestId("job-detail-state-badge")).toContainText("PUBLISHED", {
        timeout: 60_000,
      });
      await expect(page.getByTestId("job-result-published")).toBeVisible();

      const snapshotId =
        (await page.getByTestId("result-snapshot-id").textContent())?.trim() ?? "";
      const manifestDigest =
        (await page.getByTestId("result-manifest-digest").textContent())?.trim() ?? "";
      const contentDigest =
        (await page.getByTestId("result-content-digest").textContent())?.trim() ?? "";
      const sourceConfigDigest =
        (await page.getByTestId("result-source-config-digest").textContent())?.trim() ?? "";

      expect(snapshotId.length).toBeGreaterThan(0);
      expect(manifestDigest).toMatch(SHA256_HEX);
      expect(contentDigest).toMatch(SHA256_HEX);
      expect(sourceConfigDigest).toMatch(SHA256_HEX);
      expect(observedSnapshotIds.has(snapshotId)).toBe(false);
      observedSnapshotIds.add(snapshotId);

      // Open immutable Raw Snapshot Detail via SPA link & verify exact Dataset Workspace handoff
      await page.getByTestId("job-result-open-snapshot-link").click();
      await expect(page.getByTestId("raw-snapshot-detail-page")).toBeVisible();
      await expect(page.getByTestId("snapshot-detail-id")).toHaveText(snapshotId);
      await expect(page.getByTestId("snapshot-manifest-digest")).toHaveText(manifestDigest);
      await expect(page.getByTestId("snapshot-content-digest")).toHaveText(contentDigest);
      await expect(page.getByTestId("snapshot-source-config-digest")).toHaveText(
        sourceConfigDigest,
      );

      const handoffText =
        (await page.getByTestId("snapshot-handoff-json").textContent())?.trim() ?? "";
      const handoffParsed = JSON.parse(handoffText) as {
        snapshot_id?: unknown;
        manifest_digest?: unknown;
      };
      expect(handoffParsed).toEqual({
        snapshot_id: snapshotId,
        manifest_digest: manifestDigest,
      });
    }

    expect(observedJobIds.size).toBe(targets.length);
    expect(observedSnapshotIds.size).toBe(targets.length);
  });
});
