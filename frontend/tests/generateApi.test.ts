import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function writeMinimalPair(dir: string, mgmtDoc: object, predDoc: object, manifestOverride: object) {
  const mgmt = JSON.stringify(mgmtDoc);
  const pred = JSON.stringify(predDoc);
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
        management: {
          file: "management.openapi.json",
          role: "management",
          sha256: sha256(mgmt),
        },
        prediction: {
          file: "prediction.openapi.json",
          role: "prediction-gateway",
          sha256: sha256(pred),
        },
      },
      ...manifestOverride,
    }),
  );
  return { mgmtSha: sha256(mgmt), predSha: sha256(pred) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("generate-api contract and provenance validation (FE01-V21 / F05)", () => {
  const validMgmt = {
    openapi: "3.1.0",
    info: { title: "Management", version: "1.0.0" },
    paths: { "/api/v1/training/jobs": {} },
  };
  const validPred = {
    openapi: "3.1.0",
    info: { title: "Prediction", version: "1.0.0" },
    paths: { "/api/v1/prediction/predict": {} },
  };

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
    const pred = JSON.stringify(validPred);
    writeMinimalPair(dir, validMgmt, validPred, {
      contracts: {
        management: { file: "management.openapi.json", role: "management", sha256: "0".repeat(64) },
        prediction: { file: "prediction.openapi.json", role: "prediction-gateway", sha256: sha256(pred) },
      },
    });

    const res = runGenerate(["--contracts-dir", dir, "--output-dir", outDir]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("SHA-256 digest mismatch");
  });

  it("fails closed when management and prediction OpenAPI files are role-swapped", () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    writeMinimalPair(dir, validPred, validMgmt, {});

    const res = runGenerate(["--contracts-dir", dir, "--output-dir", outDir]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("possible role swap");
  });

  it("rejects inconsistent VERIFIED manifest claiming verified without valid revision or image evidence (F05)", () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    writeMinimalPair(dir, validMgmt, validPred, {
      provenance_status: "VERIFIED",
      source_revision: null,
    });

    const res = runGenerate(["--contracts-dir", dir, "--output-dir", outDir]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("40-hex source_revision");

    const dir2 = makeTempDir();
    const mgmtStr = JSON.stringify(validMgmt);
    const predStr = JSON.stringify(validPred);
    const rev = "a".repeat(40);
    writeMinimalPair(dir2, validMgmt, validPred, {
      provenance_status: "VERIFIED",
      source_revision: rev,
      contracts: {
        management: {
          file: "management.openapi.json",
          role: "management",
          sha256: sha256(mgmtStr),
          source_revision: rev,
          built_image_identity: `sha256:${"1".repeat(64)}`,
          image_identity: `sha256:${"2".repeat(64)}`,
        },
        prediction: {
          file: "prediction.openapi.json",
          role: "prediction-gateway",
          sha256: sha256(predStr),
          source_revision: rev,
          built_image_identity: `sha256:${"1".repeat(64)}`,
          image_identity: `sha256:${"1".repeat(64)}`,
        },
      },
    });

    const res2 = runGenerate(["--contracts-dir", dir2, "--output-dir", outDir]);
    expect(res2.status).not.toBe(0);
    expect(res2.stderr).toContain("matching built/running image_identity");
  });

  it("rejects external $ref pointers before invoking openapi-typescript (F05)", () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    const mgmtWithExternalRef = {
      ...validMgmt,
      components: {
        schemas: {
          BadRef: { $ref: "https://evil.example/schema.json" },
        },
      },
    };
    writeMinimalPair(dir, mgmtWithExternalRef, validPred, {});

    const res = runGenerate(["--contracts-dir", dir, "--output-dir", outDir]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("unsupported external or non-local $ref");
  });

  it("delegates --require-verified-provenance to authoritative export_openapi.py and fails closed (F05)", () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    writeMinimalPair(dir, validMgmt, validPred, {
      provenance_status: "UNVERIFIED",
      source_revision: null,
    });

    const res = runGenerate([
      "--contracts-dir",
      dir,
      "--output-dir",
      outDir,
      "--require-verified-provenance",
    ]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Authoritative export_openapi.py verification failed");
  });

  it("typechecks ingestion client types when optional ingestion schemas are absent (IRH-PR05)", () => {
    const dir = makeTempDir();
    // Simulate a base Reference runtime contract (ML_INGESTION_ENABLED=false)
    // where generated/management.ts omits /api/v1/ingestion/* paths and schemas.
    const stubMgmtPath = join(dir, "management.ts");
    writeFileSync(
      stubMgmtPath,
      "export interface paths {}\nexport interface components { schemas: Record<never, never>; }\n",
    );
    const probePath = join(dir, "probe.ts");
    writeFileSync(
      probePath,
      [
        'import type { AvailableSourceItem, AvailableSourcePageResponse, IngestionJobMetadataResponse, IngestionJobPageResponse, IngestionSubmitRequestBody, RawSnapshotMetadataResponse, RawSnapshotPageResponse } from "./ingestionTypes";',
        "export type Check = [AvailableSourceItem, AvailableSourcePageResponse, IngestionJobMetadataResponse, IngestionJobPageResponse, IngestionSubmitRequestBody, RawSnapshotMetadataResponse, RawSnapshotPageResponse];",
      ].join("\n"),
    );
    // Point relative import `../generated/management` to our ingestion-disabled stub via paths.
    const shimPath = join(dir, "ingestionTypes.ts");
    const realSource = resolve(process.cwd(), "src/api/management/ingestionTypes.ts");
    writeFileSync(
      shimPath,
      `import type { components } from "./management";\n` +
        readFileSync(realSource, "utf-8").replace(
          /^import type \{ components \} from "\.\.\/generated\/management";\n/,
          "",
        ),
    );
    const tscBin = resolve(process.cwd(), "node_modules/.bin/tsc");
    const res = spawnSync(tscBin, ["--noEmit", "--strict", "--target", "ES2022", "--module", "ESNext", "--moduleResolution", "Bundler", probePath], {
      cwd: dir,
      encoding: "utf-8",
    });
    expect(res.status, res.stdout + res.stderr).toBe(0);
  }, 20_000);
});
