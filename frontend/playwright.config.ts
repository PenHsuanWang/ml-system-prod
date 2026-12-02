import { existsSync } from "node:fs";

import { defineConfig } from "@playwright/test";

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath =
  process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"] ||
  (process.platform === "darwin" && existsSync(MAC_CHROME) ? MAC_CHROME : undefined);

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
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
});
