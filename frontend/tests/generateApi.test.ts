import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(process.cwd(), "scripts/generate-api.mjs");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ml-fe-gen-test-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function runGenerate(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: "utf-8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("generate-api contract validation (FE01-V21)", () => {
  it("fails closed when contract bundle is missing", () => {
    const emptyDir = makeTempDir();
    const outDir = makeTempDir();
    const res = runGenerate(["--contracts-dir", emptyDir, "--output-dir", outDir]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Missing contract manifest.json");
  });

  it("fails closed when a schema digest does not match manifest.json", () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    const mgmt = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Management", version: "1.0.0" },
      paths: { "/api/v1/training/jobs": {} },
    });
    const pred = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Prediction", version: "1.0.0" },
      paths: { "/api/v1/prediction/predict": {} },
    });
    writeFileSync(join(dir, "management.openapi.json"), mgmt);
    writeFileSync(join(dir, "prediction.openapi.json"), pred);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        manifest_version: 1,
        deployment_profile: "test",
        provenance_status: "UNVERIFIED",
        source_revision: null,
        contracts: {
          management: { file: "management.openapi.json", role: "management", sha256: "0".repeat(64) },
          prediction: { file: "prediction.openapi.json", role: "prediction-gateway", sha256: sha256(pred) },
        },
      }),
    );

    const res = runGenerate(["--contracts-dir", dir, "--output-dir", outDir]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("SHA-256 digest mismatch");
  });

  it("fails closed when management and prediction OpenAPI files are role-swapped", () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    const swappedMgmt = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Prediction", version: "1.0.0" },
      paths: { "/api/v1/prediction/predict": {} },
    });
    const swappedPred = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Management", version: "1.0.0" },
      paths: { "/api/v1/training/jobs": {} },
    });
    writeFileSync(join(dir, "management.openapi.json"), swappedMgmt);
    writeFileSync(join(dir, "prediction.openapi.json"), swappedPred);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        manifest_version: 1,
        deployment_profile: "test",
        provenance_status: "UNVERIFIED",
        source_revision: null,
        contracts: {
          management: { file: "management.openapi.json", role: "management", sha256: sha256(swappedMgmt) },
          prediction: { file: "prediction.openapi.json", role: "prediction-gateway", sha256: sha256(swappedPred) },
        },
      }),
    );

    const res = runGenerate(["--contracts-dir", dir, "--output-dir", outDir]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("possible role swap");
  });

  it("fails closed when --require-verified-provenance is requested on an UNVERIFIED bundle", () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    const mgmt = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Management", version: "1.0.0" },
      paths: { "/api/v1/training/jobs": {} },
    });
    const pred = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Prediction", version: "1.0.0" },
      paths: { "/api/v1/prediction/predict": {} },
    });
    writeFileSync(join(dir, "management.openapi.json"), mgmt);
    writeFileSync(join(dir, "prediction.openapi.json"), pred);
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        manifest_version: 1,
        deployment_profile: "local-dev",
        provenance_status: "UNVERIFIED",
        source_revision: null,
        contracts: {
          management: { file: "management.openapi.json", role: "management", sha256: sha256(mgmt) },
          prediction: { file: "prediction.openapi.json", role: "prediction-gateway", sha256: sha256(pred) },
        },
      }),
    );

    const res = runGenerate([
      "--contracts-dir",
      dir,
      "--output-dir",
      outDir,
      "--require-verified-provenance",
    ]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("UNVERIFIED");
  });
});
