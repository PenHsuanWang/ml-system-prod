import { existsSync } from "node:fs";

import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath =
  process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"] ||
  (process.platform === "darwin" && existsSync(MAC_CHROME) ? MAC_CHROME : undefined);

/**
 * Explicit Playwright acceptance profiles:
 * - `m1` (default): M1 Compose spike (`integration-spike.spec.ts`), Application Shell
 *   (`application-shell.spec.ts`), and MLP Model Service Portal (`model-service-portal.spec.ts`).
 *   Excludes `ebm-portal-qualification.spec.ts` and `data-ingestion-qualification.spec.ts` so
 *   strict no-skip M1 runs never skip unprovisioned release fixtures.
 * - `ebm-mvp`: Formal EBM MVP Portal qualification (`ebm-portal-qualification.spec.ts`), failing
 *   closed if `PORTAL_EBM_ENDPOINT_ID` is absent.
 * - `all`: Combined M1 + Shell + MLP + EBM Portal suite (preserves existing FE-PR06 `all` contract).
 * - `ingestion-mvp`: Formal FE-PR07 Data Discovery & Ingestion qualification
 *   (`data-ingestion-qualification.spec.ts`), failing closed if ingestion fixtures are absent.
 * - `dataset-build-mvp`: FE-PR08 real HTTP build using separately enrolled published snapshots.
 * - `training-mvp`: FE-PR09 real EBM training with an enrolled immutable dataset.
 * - `model-governance-mvp`: FE-PR10 real EBM model registry inspection, approval, and handoff.
 * - `deployment-mvp`: FE-PR11 real EBM rollout, replacement, rollback, and prediction.
 * - `full-lifecycle-mvp`: C3 real browser lifecycle on fresh, runner-enrolled resources.
 */
const NATIVE_DISCOVERY_SPEC_PATTERN = /native-source-discovery\.spec\.ts$/;
const EBM_SPEC_PATTERN = /ebm-portal-qualification\.spec\.ts$/;
const INGESTION_SPEC_PATTERN = /data-ingestion-qualification\.spec\.ts$/;

const DATASET_SPEC_PATTERN = /dataset-build-qualification\.spec\.ts$/;

const TRAINING_SPEC_PATTERN = /training-qualification\.spec\.ts$/;

const MODEL_GOVERNANCE_SPEC_PATTERN = /model-governance-qualification\.spec\.ts$/;

const FULL_LIFECYCLE_SPEC_PATTERN = /full-lifecycle-qualification\.spec\.ts$/;

const DEPLOYMENT_SPEC_PATTERN = /deployment-qualification\.spec\.ts$/;

type AcceptanceProfile =
  | "m1"
  | "ebm-mvp"
  | "all"
  | "ingestion-mvp"
  | "dataset-build-mvp"
  | "training-mvp"
  | "model-governance-mvp"
  | "deployment-mvp"
  | "full-lifecycle-mvp"
  | "native-discovery";

function resolveAcceptanceProfile(raw: string | undefined): AcceptanceProfile {
  const normalized = (raw ?? "m1").trim().toLowerCase();
  if (
    normalized === "m1" ||
    normalized === "ebm-mvp" ||
    normalized === "all" ||
    normalized === "ingestion-mvp" ||
    normalized === "dataset-build-mvp" ||
    normalized === "training-mvp" ||
    normalized === "model-governance-mvp" ||
    normalized === "deployment-mvp" ||
    normalized === "full-lifecycle-mvp" ||
    normalized === "native-discovery"
  ) {
    return normalized;
  }
  throw new Error(
    `Unsupported PLAYWRIGHT_E2E_PROFILE '${raw}'. Expected 'm1', 'ebm-mvp', 'all', 'ingestion-mvp', 'dataset-build-mvp', 'training-mvp', 'model-governance-mvp', 'deployment-mvp', 'full-lifecycle-mvp', or 'native-discovery'.`,
  );
}

const activeProfile = resolveAcceptanceProfile(process.env["PLAYWRIGHT_E2E_PROFILE"]);

const M1_PROJECT: NonNullable<PlaywrightTestConfig["projects"]>[number] = {
  name: "chromium",
  testIgnore: [
    EBM_SPEC_PATTERN,
    INGESTION_SPEC_PATTERN,
    DATASET_SPEC_PATTERN,
    TRAINING_SPEC_PATTERN,
    MODEL_GOVERNANCE_SPEC_PATTERN,
    DEPLOYMENT_SPEC_PATTERN,
    FULL_LIFECYCLE_SPEC_PATTERN,
    NATIVE_DISCOVERY_SPEC_PATTERN,
  ],
  use: { browserName: "chromium" },
};

const EBM_PROJECT: NonNullable<PlaywrightTestConfig["projects"]>[number] = {
  name: "ebm-mvp",
  testMatch: [EBM_SPEC_PATTERN],
  use: { browserName: "chromium" },
};

const INGESTION_PROJECT: NonNullable<PlaywrightTestConfig["projects"]>[number] = {
  name: "ingestion-mvp",
  testMatch: [INGESTION_SPEC_PATTERN],
  use: { browserName: "chromium" },
};

const DATASET_PROJECT: NonNullable<PlaywrightTestConfig["projects"]>[number] = {
  name: "dataset-build-mvp",
  testMatch: [DATASET_SPEC_PATTERN],
  use: { browserName: "chromium" },
};

const TRAINING_PROJECT: NonNullable<PlaywrightTestConfig["projects"]>[number] = {
  name: "training-mvp",
  testMatch: [TRAINING_SPEC_PATTERN],
  use: { browserName: "chromium" },
};

const MODEL_GOVERNANCE_PROJECT: NonNullable<PlaywrightTestConfig["projects"]>[number] = {
  name: "model-governance-mvp",
  testMatch: [MODEL_GOVERNANCE_SPEC_PATTERN],
  use: { browserName: "chromium" },
};

const DEPLOYMENT_PROJECT: NonNullable<PlaywrightTestConfig["projects"]>[number] = {
  name: "deployment-mvp",
  testMatch: [DEPLOYMENT_SPEC_PATTERN],
  use: { browserName: "chromium" },
};

const profiles: Record<AcceptanceProfile, NonNullable<PlaywrightTestConfig["projects"]>> = {
  m1: [M1_PROJECT],
  "native-discovery": [{
    name: "native-discovery", testMatch: [NATIVE_DISCOVERY_SPEC_PATTERN], use: { browserName: "chromium" },
  }],
  "ebm-mvp": [EBM_PROJECT],
  "ingestion-mvp": [INGESTION_PROJECT],
  "dataset-build-mvp": [DATASET_PROJECT],
  "training-mvp": [TRAINING_PROJECT],
  "model-governance-mvp": [MODEL_GOVERNANCE_PROJECT],
  "deployment-mvp": [DEPLOYMENT_PROJECT],
  "full-lifecycle-mvp": [{
    name: "full-lifecycle-mvp",
    testMatch: [FULL_LIFECYCLE_SPEC_PATTERN],
    use: { browserName: "chromium" },
  }],
  all: [M1_PROJECT, EBM_PROJECT],
};

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [
    ["list"],
    ...(process.env["PLAYWRIGHT_JSON_OUTPUT"]
      ? [["json", { outputFile: process.env["PLAYWRIGHT_JSON_OUTPUT"] }] as const]
      : []),
  ],
  use: {
    baseURL: process.env["PLAYWRIGHT_BASE_URL"] ?? "http://127.0.0.1:8080",
    headless: true,
    navigationTimeout: 20_000,
    actionTimeout: 15_000,
    // Disable raw trace/video/screenshot artifacts by default so credentials & tokens are never persisted.
    trace: "off",
    video: "off",
    screenshot: "off",
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  projects: profiles[activeProfile],
});
