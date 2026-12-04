/**
 * R01 — Strict M1 acceptance compatibility & EBM MVP profile selection regression tests.
 *
 * Verifies via actual Playwright test discovery (`playwright test --list`) that:
 * 1. Default M1 profile (`PLAYWRIGHT_E2E_PROFILE` unset or `m1`) selects all mandatory M1,
 *    Application Shell, and MLP Portal tests while excluding `ebm-portal-qualification.spec.ts`.
 * 2. Explicit `ebm-mvp` profile selects ONLY `B1-E2E-EBM`, which contains zero `test.skip`
 *    calls and fails closed when `PORTAL_EBM_ENDPOINT_ID` is absent.
 * 3. `all` profile selects both M1/Shell/MLP and EBM qualification suites.
 * 4. Unsupported profile values fail closed with non-zero exit code.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const TESTS_DIR = fileURLToPath(new URL(".", import.meta.url));
const FRONTEND_DIR = resolve(TESTS_DIR, "..");
const PLAYWRIGHT_BIN = resolve(
  FRONTEND_DIR,
  "node_modules/.bin",
  process.platform === "win32" ? "playwright.cmd" : "playwright",
);

function listPlaywrightTests(profile?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (profile === undefined) {
    delete env["PLAYWRIGHT_E2E_PROFILE"];
  } else {
    env["PLAYWRIGHT_E2E_PROFILE"] = profile;
  }
  return execFileSync(PLAYWRIGHT_BIN, ["test", "--list"], {
    cwd: FRONTEND_DIR,
    env,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("R01: Playwright M1 vs. EBM MVP acceptance profile isolation", () => {
  it("selects all mandatory M1, Shell, and MLP Portal scenarios in default M1 profile without selecting EBM qualification", () => {
    const output = listPlaywrightTests(undefined);

    // Every mandatory M1 scenario prefix required by scripts/run_frontend_compose_e2e.py
    expect(output).toContain("S02:");
    expect(output).toContain("S03–S06 & S08:");
    expect(output).toContain("S07:");
    expect(output).toContain("FE03-V29 / V30 / V36:");
    // Shell + MLP Portal regressions
    expect(output).toContain("FE04-SHELL:");
    expect(output).toContain("B1-E2E-MLP:");
    // Unprovisioned release qualifications MUST NOT be selected under default M1 profile
    expect(output).not.toContain("B1-E2E-EBM:");
    expect(output).not.toContain("ebm-portal-qualification.spec.ts");
    expect(output).not.toContain("B2-E2E-INGESTION:");
    expect(output).not.toContain("data-ingestion-qualification.spec.ts");
    expect(output).not.toContain("dataset-build-qualification.spec.ts");
    expect(output).not.toContain("training-qualification.spec.ts");
    expect(output).not.toContain("model-governance-qualification.spec.ts");
    expect(output).not.toContain("deployment-qualification.spec.ts");
  }, 15_000);

  it("selects ONLY B1-E2E-EBM under ebm-mvp, ONLY B2-E2E-INGESTION under ingestion-mvp, and preserves all profile", () => {
    const ebmOnly = listPlaywrightTests("ebm-mvp");
    expect(ebmOnly).toContain("B1-E2E-EBM:");
    expect(ebmOnly).toContain("ebm-portal-qualification.spec.ts");
    expect(ebmOnly).not.toContain("B1-E2E-MLP:");
    expect(ebmOnly).not.toContain("B2-E2E-INGESTION:");
    expect(ebmOnly).not.toContain("S02:");

    const ingestionOnly = listPlaywrightTests("ingestion-mvp");
    expect(ingestionOnly).toContain("B2-E2E-INGESTION:");
    expect(ingestionOnly).toContain("data-ingestion-qualification.spec.ts");
    expect(ingestionOnly).not.toContain("B1-E2E-MLP:");
    expect(ingestionOnly).not.toContain("B1-E2E-EBM:");
    expect(ingestionOnly).not.toContain("S02:");

    const combined = listPlaywrightTests("all");
    expect(combined).toContain("S02:");
    expect(combined).toContain("FE04-SHELL:");
    expect(combined).toContain("B1-E2E-MLP:");
    expect(combined).toContain("B1-E2E-EBM:");
    expect(combined).not.toContain("B2-E2E-INGESTION:");
    expect(combined).not.toContain("B3-E2E-DATASET:");
    const datasetOnly = listPlaywrightTests("dataset-build-mvp");
    expect(datasetOnly).toContain("B3-E2E-DATASET:");
    expect(datasetOnly).not.toContain("B1-E2E-EBM:");
    expect(datasetOnly).not.toContain("B2-E2E-INGESTION:");
    expect(datasetOnly).not.toContain("S02:");
  }, 20_000);

  it("isolates B4 real runtime fixtures from M1, all, and dataset-build qualification", () => {
    const training = listPlaywrightTests("training-mvp");
    expect(training).toContain("B4-E2E-TRAINING:");
    expect(training).toContain("Total: 1 test in 1 file");
    expect(listPlaywrightTests("all")).not.toContain("B4-E2E-TRAINING:");
    expect(listPlaywrightTests("dataset-build-mvp")).not.toContain("B4-E2E-TRAINING:");
    const spec = readFileSync(resolve(FRONTEND_DIR, "e2e/training-qualification.spec.ts"), "utf-8");
    expect(spec).not.toMatch(/\btest\.skip\s*\(/);
    expect(spec).toContain('fixture("TRAINING_DATASET_DIGEST")');
  }, 15_000);

  it("isolates B5 model-governance real runtime fixtures from M1, all, and training qualification", () => {
    const governance = listPlaywrightTests("model-governance-mvp");
    expect(governance).toContain("B5-E2E-GOVERNANCE:");
    expect(governance).toContain("Total: 1 test in 1 file");
    expect(listPlaywrightTests("all")).not.toContain("B5-E2E-GOVERNANCE:");
    expect(listPlaywrightTests("training-mvp")).not.toContain("B5-E2E-GOVERNANCE:");
    const spec = readFileSync(
      resolve(FRONTEND_DIR, "e2e/model-governance-qualification.spec.ts"),
      "utf-8",
    );
    expect(spec).not.toMatch(/\btest\.skip\s*\(/);
    expect(spec).toContain('fixture("GOVERNANCE_BINDING_ID")');
    expect(spec).toContain('fixture("GOVERNANCE_BINDING_DIGEST")');
  }, 15_000);

  it("isolates real B6 qualification from existing acceptance profiles", () => {
    const b6 = listPlaywrightTests("deployment-mvp");
    expect(b6).toContain("B6-E2E-DEPLOYMENT:");
    expect(b6).toContain("Total: 1 test in 1 file");
    expect(listPlaywrightTests("all")).not.toContain("B6-E2E-DEPLOYMENT:");
    expect(listPlaywrightTests("model-governance-mvp")).not.toContain("B6-E2E-DEPLOYMENT:");
    const spec = readFileSync(resolve(FRONTEND_DIR, "e2e/deployment-qualification.spec.ts"), "utf-8");
    expect(spec).not.toMatch(/\btest\.skip\s*\(/);
    expect(spec).toContain('fixture("DEPLOYMENT_MVP_SECONDARY_HANDOFF")');
  }, 15_000);

  it("selects only the full lifecycle spec and keeps it out of every existing profile", () => {
    const c3 = listPlaywrightTests("full-lifecycle-mvp");
    expect(c3).toContain("C3 full EBM lifecycle");
    expect(c3).toContain("Total: 1 test in 1 file");
    for (const profile of ["m1", "ebm-mvp", "all", "ingestion-mvp", "dataset-build-mvp",
      "training-mvp", "model-governance-mvp", "deployment-mvp"]) {
      expect(listPlaywrightTests(profile)).not.toContain("full-lifecycle-qualification.spec.ts");
    }
  }, 30_000);

  it("rejects missing C3 fixture enrollment before launching Chromium", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_E2E_PROFILE: "full-lifecycle-mvp" };
    const output = mkdtempSync(resolve(tmpdir(), "c3-missing-fixture."));
    delete env["C3_BROWSER_FIXTURE"];
    delete env["PLAYWRIGHT_JSON_OUTPUT"];
    try {
      execFileSync(PLAYWRIGHT_BIN, ["test", "--reporter=line", "--output", output], {
        cwd: FRONTEND_DIR, env, encoding: "utf-8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      });
      throw new Error("Missing enrollment passed");
    } catch (error) {
      expect(error).toMatchObject({ status: 1, stdout: expect.stringContaining("C3_BROWSER_FIXTURE is required") });
      expect((error as { stdout: string }).stdout).not.toContain("skipped");
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  }, 20_000);

  it("fails closed on invalid PLAYWRIGHT_E2E_PROFILE and enforces zero test.skip in Portal & Ingestion E2E specs", () => {
    expect(() => listPlaywrightTests("unsupported-profile")).toThrow();

    const mlpSpec = readFileSync(
      resolve(FRONTEND_DIR, "e2e/model-service-portal.spec.ts"),
      "utf-8",
    );
    const ebmSpec = readFileSync(
      resolve(FRONTEND_DIR, "e2e/ebm-portal-qualification.spec.ts"),
      "utf-8",
    );
    const ingestionSpec = readFileSync(
      resolve(FRONTEND_DIR, "e2e/data-ingestion-qualification.spec.ts"),
      "utf-8",
    );
    expect(mlpSpec).not.toMatch(/\btest\.skip\s*\(/);
    expect(ebmSpec).not.toMatch(/\btest\.skip\s*\(/);
    expect(ingestionSpec).not.toMatch(/\btest\.skip\s*\(/);
    expect(ebmSpec).toContain("PORTAL_EBM_ENDPOINT_ID");
    expect(ebmSpec).toContain("throw new Error");
    expect(ingestionSpec).toContain("INGESTION_SOURCES");
    expect(ingestionSpec).toContain("throw new Error");
    // B2-F05: Preserve volatile memory-only session across multi-source loop (only 1 initial page.goto,
    // authenticated SPA navigation via nav-link-studio-sources, multi-source EBM requirement, and
    // authoritative detail readiness before observation).
    const gotoMatches = ingestionSpec.match(/\bpage\.goto\s*\(/g) ?? [];
    expect(gotoMatches.length).toBe(1);
    expect(ingestionSpec).toContain("nav-link-studio-sources");
    expect(ingestionSpec).toContain("INGESTION_ALLOW_SINGLE_SOURCE_SMOKE");
    expect(ingestionSpec).toContain("job-detail-terminality-badge");
  }, 15_000);
});
