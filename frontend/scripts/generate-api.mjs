#!/usr/bin/env node
/**
 * Deterministically generate separate Management and Prediction Gateway TypeScript
 * API modules from an exported, digest-verified OpenAPI contract bundle.
 *
 * Lightweight local checks verify file presence, SHA-256 digests, role anchors,
 * manifest provenance consistency, and reject external $ref pointers.
 *
 * Authoritative contract & provenance verification belongs to
 * `scripts/export_openapi.py --verify-only [--require-verified-provenance]`.
 * Passing `--require-verified-provenance` here delegates directly to that Python
 * verifier and fails closed if it is unavailable.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(FRONTEND_DIR, "..");
const PYTHON_EXPORTER = resolve(REPO_ROOT, "scripts/export_openapi.py");
const DEFAULT_CONTRACTS_DIR = process.env.ML_CONTRACTS_DIR
  ? resolve(process.env.ML_CONTRACTS_DIR)
  : resolve(REPO_ROOT, "var/contracts");
const DEFAULT_OUTPUT_DIR = resolve(FRONTEND_DIR, "src/api/generated");

const HEX_40 = /^[a-f0-9]{40}$/;
const HEX_64 = /^[a-f0-9]{64}$/;

const REQUIRED_CONTRACTS = [
  {
    key: "management",
    expectedFile: "management.openapi.json",
    expectedRole: "management",
    outputFile: "management.ts",
    anchorPath: "/api/v1/training/jobs",
  },
  {
    key: "prediction",
    expectedFile: "prediction.openapi.json",
    expectedRole: "prediction-gateway",
    outputFile: "prediction.ts",
    anchorPath: "/api/v1/prediction/predict",
  },
];

function fail(message) {
  process.stderr.write(`ERROR [generate-api]: ${message}\n`);
  process.exit(1);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function parseArgs(argv) {
  let contractsDir = DEFAULT_CONTRACTS_DIR;
  let outputDir = DEFAULT_OUTPUT_DIR;
  let verifyDeterminism = false;
  let requireVerifiedProvenance = false;
  let pythonBin = process.env.ML_PYTHON_BIN || "python3";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--contracts-dir") {
      const value = argv[i + 1];
      if (!value) fail("--contracts-dir requires a path value");
      contractsDir = resolve(value);
      i += 1;
    } else if (arg === "--output-dir") {
      const value = argv[i + 1];
      if (!value) fail("--output-dir requires a path value");
      outputDir = resolve(value);
      i += 1;
    } else if (arg === "--verify-determinism") {
      verifyDeterminism = true;
    } else if (arg === "--require-verified-provenance") {
      requireVerifiedProvenance = true;
    } else if (arg === "--python") {
      const value = argv[i + 1];
      if (!value) fail("--python requires an executable path");
      pythonBin = value;
      i += 1;
    } else {
      fail(`Unsupported argument: ${arg}`);
    }
  }
  return { contractsDir, outputDir, verifyDeterminism, requireVerifiedProvenance, pythonBin };
}

function readRegularJson(filePath, label) {
  if (!existsSync(filePath)) {
    fail(
      `Missing ${label} at ${filePath}. Export and verify contracts first with: python scripts/export_openapi.py`,
    );
  }
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    fail(`${label} at ${filePath} must be a regular file`);
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      fail(`${label} must be a JSON object`);
    }
    return parsed;
  } catch (error) {
    fail(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Reject any non-local $ref pointer so codegen never dereferences external files or URLs. */
function assertLocalRefsOnly(node, label) {
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) {
        if (item && typeof item === "object") stack.push(item);
      }
      continue;
    }
    if (current && typeof current === "object") {
      for (const [key, value] of Object.entries(current)) {
        if (key === "$ref") {
          if (typeof value !== "string" || !value.startsWith("#/")) {
            fail(`${label} contains unsupported external or non-local $ref: ${String(value)}`);
          }
        } else if (value && typeof value === "object") {
          stack.push(value);
        }
      }
    }
  }
}

/** Authoritative Python exporter verification (required when strict provenance is requested). */
function runAuthoritativePythonVerify(contractsDir, pythonBin, requireVerifiedProvenance) {
  if (!existsSync(PYTHON_EXPORTER)) {
    fail(
      `Authoritative verifier ${PYTHON_EXPORTER} is unavailable. Run 'python scripts/export_openapi.py --verify-only --require-verified-provenance' before building.`,
    );
  }
  const args = [PYTHON_EXPORTER, "--verify-only", "--output-dir", contractsDir];
  if (requireVerifiedProvenance) {
    args.push("--require-verified-provenance");
  }
  try {
    execFileSync(pythonBin, args, {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error ? String(error.stderr).trim() : "";
    fail(
      `Authoritative export_openapi.py verification failed: ${stderr || (error instanceof Error ? error.message : String(error))}`,
    );
  }
}

/** Lightweight consistency checks for manifest digests, roles, provenance shape, and local $refs. */
function verifyContractBundle(contractsDir, pythonBin, requireVerifiedProvenance) {
  if (requireVerifiedProvenance) {
    runAuthoritativePythonVerify(contractsDir, pythonBin, true);
  }

  const manifestPath = join(contractsDir, "manifest.json");
  const manifest = readRegularJson(manifestPath, "contract manifest.json");

  if (manifest.manifest_version !== 1) {
    fail(`Unsupported manifest_version: ${String(manifest.manifest_version)}`);
  }
  if (typeof manifest.deployment_profile !== "string" || !manifest.deployment_profile) {
    fail("manifest.json is missing deployment_profile");
  }
  if (manifest.provenance_status !== "VERIFIED" && manifest.provenance_status !== "UNVERIFIED") {
    fail(`Invalid provenance_status in manifest.json: ${String(manifest.provenance_status)}`);
  }
  if (manifest.provenance_status === "UNVERIFIED" && manifest.source_revision !== null) {
    fail("UNVERIFIED manifest.json must declare source_revision: null");
  }
  if (manifest.provenance_status === "VERIFIED") {
    if (typeof manifest.source_revision !== "string" || !HEX_40.test(manifest.source_revision)) {
      fail("VERIFIED manifest.json must declare a 40-hex source_revision");
    }
  }
  if (typeof manifest.contracts !== "object" || manifest.contracts === null) {
    fail("manifest.json is missing contracts mapping");
  }

  const verified = {};
  for (const spec of REQUIRED_CONTRACTS) {
    const entry = manifest.contracts[spec.key];
    if (typeof entry !== "object" || entry === null) {
      fail(`manifest.json is missing contracts.${spec.key}`);
    }
    if (entry.file !== spec.expectedFile) {
      fail(
        `manifest.json contracts.${spec.key}.file expected '${spec.expectedFile}', got '${String(entry.file)}'`,
      );
    }
    if (entry.role !== spec.expectedRole) {
      fail(
        `Role mismatch for ${spec.key}: expected '${spec.expectedRole}', got '${String(entry.role)}'`,
      );
    }
    if (typeof entry.sha256 !== "string" || !HEX_64.test(entry.sha256)) {
      fail(`Invalid sha256 digest in manifest.json for ${spec.key}`);
    }
    if (manifest.provenance_status === "VERIFIED") {
      if (entry.source_revision !== manifest.source_revision) {
        fail(`VERIFIED manifest.json contracts.${spec.key}.source_revision is inconsistent`);
      }
      if (
        typeof entry.image_identity !== "string" ||
        !entry.image_identity ||
        entry.built_image_identity !== entry.image_identity
      ) {
        fail(`VERIFIED manifest.json contracts.${spec.key} lacks matching built/running image_identity`);
      }
    }

    const schemaPath = join(contractsDir, spec.expectedFile);
    const actualSha = sha256File(schemaPath);
    if (actualSha !== entry.sha256) {
      fail(
        `SHA-256 digest mismatch for ${spec.expectedFile}: manifest=${entry.sha256}, actual=${actualSha}`,
      );
    }

    const doc = readRegularJson(schemaPath, spec.expectedFile);
    if (typeof doc.openapi !== "string" || !doc.openapi.startsWith("3.1.")) {
      fail(`${spec.expectedFile} must declare OpenAPI 3.1.x (got '${String(doc.openapi)}')`);
    }
    if (typeof doc.paths !== "object" || doc.paths === null || !(spec.anchorPath in doc.paths)) {
      fail(
        `${spec.expectedFile} is missing expected ${spec.expectedRole} anchor path '${spec.anchorPath}' (possible role swap)`,
      );
    }
    assertLocalRefsOnly(doc, spec.expectedFile);

    verified[spec.key] = {
      file: spec.expectedFile,
      role: spec.expectedRole,
      sha256: actualSha,
      schemaPath,
      outputFile: spec.outputFile,
    };
  }

  return { manifest, verified };
}

function getGeneratorVersion() {
  const pkgPath = join(FRONTEND_DIR, "node_modules/openapi-typescript/package.json");
  if (!existsSync(pkgPath)) {
    fail("openapi-typescript is not installed. Run 'npm ci' inside frontend/ first.");
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  return String(pkg.version);
}

function getObservedGitRevision() {
  try {
    const rev = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return HEX_40.test(rev) ? rev : null;
  } catch {
    return null;
  }
}

function generateInto(targetDir, manifest, verified, generatorVersion, observedGitRev) {
  mkdirSync(targetDir, { recursive: true });
  const binPath = join(
    FRONTEND_DIR,
    "node_modules/.bin",
    process.platform === "win32" ? "openapi-typescript.cmd" : "openapi-typescript",
  );
  if (!existsSync(binPath)) {
    fail(`openapi-typescript CLI not found at ${binPath}. Run 'npm ci' first.`);
  }

  const generatedHashes = {};
  for (const spec of REQUIRED_CONTRACTS) {
    const info = verified[spec.key];
    const outPath = join(targetDir, info.outputFile);
    execFileSync(binPath, [info.schemaPath, "-o", outPath, "--alphabetize"], {
      cwd: FRONTEND_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
    generatedHashes[info.outputFile] = sha256File(outPath);
  }

  const metadata = {
    deployment_profile: manifest.deployment_profile,
    provenance_status: manifest.provenance_status,
    manifest_source_revision: manifest.source_revision ?? null,
    observed_git_revision: observedGitRev,
    generator: {
      name: "openapi-typescript",
      version: generatorVersion,
    },
    contracts: {
      management: {
        file: verified.management.file,
        role: verified.management.role,
        sha256: verified.management.sha256,
      },
      prediction: {
        file: verified.prediction.file,
        role: verified.prediction.role,
        sha256: verified.prediction.sha256,
      },
    },
  };
  const metadataPath = join(targetDir, "contract-metadata.json");
  writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf-8");
  generatedHashes["contract-metadata.json"] = sha256File(metadataPath);

  return { metadata, generatedHashes };
}

function main() {
  const { contractsDir, outputDir, verifyDeterminism, requireVerifiedProvenance, pythonBin } =
    parseArgs(process.argv.slice(2));
  const { manifest, verified } = verifyContractBundle(
    contractsDir,
    pythonBin,
    requireVerifiedProvenance,
  );
  const generatorVersion = getGeneratorVersion();
  const observedGitRev = getObservedGitRevision();

  const first = generateInto(outputDir, manifest, verified, generatorVersion, observedGitRev);

  if (verifyDeterminism) {
    const scratch = mkdtempSync(join(tmpdir(), "ml-fe-codegen-"));
    try {
      const second = generateInto(scratch, manifest, verified, generatorVersion, observedGitRev);
      for (const [fileName, hashA] of Object.entries(first.generatedHashes)) {
        const hashB = second.generatedHashes[fileName];
        if (hashA !== hashB) {
          fail(`Non-deterministic generation detected for ${fileName}: ${hashA} !== ${hashB}`);
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        status: verifyDeterminism ? "GENERATED_AND_DETERMINISTIC" : "GENERATED",
        contracts_dir: contractsDir,
        output_dir: outputDir,
        deployment_profile: first.metadata.deployment_profile,
        provenance_status: first.metadata.provenance_status,
        manifest_source_revision: first.metadata.manifest_source_revision,
        observed_git_revision: first.metadata.observed_git_revision,
        generator: first.metadata.generator,
        generated_sha256: first.generatedHashes,
      },
      null,
      2,
    )}\n`,
  );
}

main();
