import { execFileSync } from "node:child_process";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { DatasetBuilderDetail, TrainingJobSpec, TrainingRecipeDetail } from "../src/api/management/client";
import { matchesTrainingSpec, prepareTrainingSchema, validateTrainingDraft } from "../src/features/training/trainingDomain";
import { prepareBuilderSchema } from "../src/features/datasets/datasetBuildDomain";
import {
  createConfigDraftFromExample,
  evaluateConfigDraft,
  prepareConfigurationSchema,
  updateConfigDraftField,
  updateConfigDraftRawText,
  type ConfigFieldNode,
} from "../src/shared/schema/configurationSchema";
import { assertSafeRuntimeSchema, preparePredictionContract } from "../src/shared/schema/predictionSchema";
import {
  applyStructuredInputChange,
  ConfigSchemaEditor,
  parseStrictBooleanToken,
  parseStrictNumericInput,
  parseStrictScalarArrayInput,
} from "../src/shared/ui/ConfigSchemaEditor";

/**
 * Exact emitted Dataset Builder 2.0.0 `request_schema` derived directly from
 * `src/api/datasets/build_jobs.py::BuildRequest.model_json_schema()` + `builder()`.
 */
const REAL_BUILDER_2_0_0_SCHEMA = {
  $defs: {
    BuilderConfiguration: {
      additionalProperties: false,
      properties: {
        recipe_id: {
          maxLength: 128,
          minLength: 1,
          pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
          title: "Recipe Id",
          type: "string",
        },
        segment_id: {
          maximum: 2147483647,
          minimum: 1,
          title: "Segment Id",
          type: "integer",
        },
        split_seed: {
          default: 43,
          maximum: 2147483647,
          minimum: 0,
          title: "Split Seed",
          type: "integer",
        },
        log1p: {
          default: true,
          title: "Log1P",
          type: "boolean",
        },
      },
      required: ["recipe_id", "segment_id"],
      title: "BuilderConfiguration",
      type: "object",
    },
    SnapshotInput: {
      additionalProperties: false,
      properties: {
        role: {
          enum: ["fdc", "wafer"],
          title: "Role",
          type: "string",
        },
        snapshot_id: {
          maxLength: 128,
          minLength: 1,
          pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
          title: "Snapshot Id",
          type: "string",
        },
        manifest_digest: {
          pattern: "^[a-f0-9]{64}$",
          title: "Manifest Digest",
          type: "string",
        },
      },
      required: ["role", "snapshot_id", "manifest_digest"],
      title: "SnapshotInput",
      type: "object",
    },
  },
  additionalProperties: false,
  properties: {
    builder_id: {
      const: "ebm-dataset-builder",
      default: "ebm-dataset-builder",
      title: "Builder Id",
      type: "string",
    },
    builder_version: {
      type: "string",
      const: "2.0.0",
    },
    dataset_id: {
      maxLength: 64,
      minLength: 1,
      pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
      title: "Dataset Id",
      type: "string",
    },
    version: {
      maxLength: 64,
      minLength: 1,
      pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
      title: "Version",
      type: "string",
    },
    inputs: {
      items: { $ref: "#/$defs/SnapshotInput" },
      maxItems: 32,
      minItems: 2,
      title: "Inputs",
      type: "array",
    },
    configuration: { $ref: "#/$defs/BuilderConfiguration" },
  },
  required: ["dataset_id", "version", "inputs", "configuration", "builder_version"],
  title: "BuildRequest",
  type: "object",
};

const REAL_BUILDER_EXAMPLE = {
  builder_id: "ebm-dataset-builder",
  builder_version: "2.0.0",
  dataset_id: "example-ebm",
  version: "v1",
  inputs: [
    { role: "fdc", snapshot_id: "example-fdc", manifest_digest: "a".repeat(64) },
    { role: "wafer", snapshot_id: "example-wafer", manifest_digest: "b".repeat(64) },
  ],
  configuration: {
    recipe_id: "recipe-a",
    segment_id: 1,
    split_seed: 43,
    log1p: true,
  },
};

/**
 * Exact emitted MLP Training Recipe `spec_schema` derived from
 * `src/api/ml_schemas.py::TrainingIntent.model_json_schema()` + `training_discovery.py:167`.
 */
const REAL_MLP_RECIPE_SPEC_SCHEMA = {
  $defs: {
    Hyperparameters: {
      additionalProperties: false,
      properties: {
        epochs: { default: 30, maximum: 100, minimum: 1, title: "Epochs", type: "integer" },
        batch_size: { default: 64, maximum: 128, minimum: 1, title: "Batch Size", type: "integer" },
        learning_rate: {
          default: 0.01,
          exclusiveMinimum: 0,
          maximum: 0.1,
          title: "Learning Rate",
          type: "number",
        },
        seed: { default: 42, maximum: 2147483647, minimum: 0, title: "Seed", type: "integer" },
        optimizer: { const: "adam", default: "adam", title: "Optimizer", type: "string" },
        loss: { const: "cross_entropy", default: "cross_entropy", title: "Loss", type: "string" },
        precision: { const: "fp32", default: "fp32", title: "Precision", type: "string" },
      },
      title: "Hyperparameters",
      type: "object",
    },
    ModelConfig: {
      additionalProperties: false,
      properties: {
        hidden_units: {
          items: { maximum: 128, minimum: 1, type: "integer" },
          maxItems: 3,
          minItems: 1,
          title: "Hidden Units",
          type: "array",
        },
      },
      title: "ModelConfig",
      type: "object",
    },
    ModelIntent: {
      additionalProperties: false,
      properties: {
        architecture: { const: "mlp_v1", default: "mlp_v1", title: "Architecture", type: "string" },
        config: { $ref: "#/$defs/ModelConfig" },
      },
      title: "ModelIntent",
      type: "object",
    },
    VersionRef: {
      additionalProperties: false,
      properties: {
        id: { maxLength: 128, minLength: 1, title: "Id", type: "string" },
        version: { maxLength: 64, minLength: 1, title: "Version", type: "string" },
      },
      required: ["id", "version"],
      title: "VersionRef",
      type: "object",
    },
  },
  additionalProperties: false,
  properties: {
    schema_version: { const: "1", default: "1", title: "Schema Version", type: "string" },
    recipe: {
      $ref: "#/$defs/VersionRef",
      const: { id: "nn_classifier", version: "1.0.0" },
    },
    dataset: { $ref: "#/$defs/VersionRef" },
    model: { $ref: "#/$defs/ModelIntent" },
    training: { $ref: "#/$defs/Hyperparameters" },
    resource_profile_id: {
      const: "cpu-small-v1",
      default: "cpu-small-v1",
      title: "Resource Profile Id",
      type: "string",
    },
  },
  required: ["recipe", "dataset"],
  title: "TrainingIntent",
  type: "object",
};

const REAL_MLP_SUBMIT_EXAMPLE = {
  spec: {
    schema_version: "1",
    recipe: { id: "nn_classifier", version: "1.0.0" },
    dataset: { id: "dataset-demo", version: "2026-10-28-v1" },
    model: { architecture: "mlp_v1", config: { hidden_units: [16, 8] } },
    training: {
      epochs: 30,
      batch_size: 64,
      learning_rate: 0.01,
      seed: 42,
      optimizer: "adam",
      loss: "cross_entropy",
      precision: "fp32",
    },
    resource_profile_id: "cpu-small-v1",
  },
  retry_of_job_id: null,
};

/**
 * Exact emitted EBM Training Recipe `spec_schema` (includes 2D nested integer arrays
 * `kernel_sizes` & `strides` from `src/api/ml_schemas.py::EBMCNNConfig`).
 */
const REAL_EBM_RECIPE_SPEC_SCHEMA = {
  $defs: {
    EBMCNNConfig: {
      additionalProperties: false,
      properties: {
        channels: {
          items: { maximum: 128, minimum: 1, type: "integer" },
          maxItems: 4,
          minItems: 1,
          title: "Channels",
          type: "array",
        },
        kernel_sizes: {
          items: { items: { maximum: 7, minimum: 1, type: "integer" }, type: "array" },
          maxItems: 4,
          minItems: 1,
          title: "Kernel Sizes",
          type: "array",
        },
        strides: {
          items: { items: { maximum: 4, minimum: 1, type: "integer" }, type: "array" },
          maxItems: 4,
          minItems: 1,
          title: "Strides",
          type: "array",
        },
        features_per_pad: { default: 4, maximum: 64, minimum: 1, title: "Features Per Pad", type: "integer" },
        dropout: { default: 0.1, exclusiveMaximum: 1, minimum: 0, title: "Dropout", type: "number" },
        seed_size: {
          items: { maximum: 16, minimum: 1, type: "integer" },
          maxItems: 2,
          minItems: 2,
          title: "Seed Size",
          type: "array",
        },
      },
      title: "EBMCNNConfig",
      type: "object",
    },
    EBMHyperparameters: {
      additionalProperties: false,
      properties: {
        epochs: { default: 1, maximum: 1000, minimum: 1, title: "Epochs", type: "integer" },
        batch_size: { default: 32, maximum: 256, minimum: 3, title: "Batch Size", type: "integer" },
      },
      title: "EBMHyperparameters",
      type: "object",
    },
    EBMModelIntent: {
      additionalProperties: false,
      properties: {
        architecture: { const: "ebm_cnn_v1", default: "ebm_cnn_v1", title: "Architecture", type: "string" },
        config: { $ref: "#/$defs/EBMCNNConfig" },
      },
      title: "EBMModelIntent",
      type: "object",
    },
    EBMRecipeRef: {
      additionalProperties: false,
      properties: {
        id: { const: "ebm_poc_replay_v1", title: "Id", type: "string" },
        version: { const: "1.0.0", title: "Version", type: "string" },
      },
      required: ["id", "version"],
      title: "EBMRecipeRef",
      type: "object",
    },
    VersionRef: {
      additionalProperties: false,
      properties: {
        id: { maxLength: 128, minLength: 1, title: "Id", type: "string" },
        version: { maxLength: 64, minLength: 1, title: "Version", type: "string" },
      },
      required: ["id", "version"],
      title: "VersionRef",
      type: "object",
    },
  },
  additionalProperties: false,
  properties: {
    schema_version: { const: "1", default: "1", title: "Schema Version", type: "string" },
    recipe: {
      $ref: "#/$defs/EBMRecipeRef",
      const: { id: "ebm_poc_replay_v1", version: "1.0.0" },
    },
    dataset: { $ref: "#/$defs/VersionRef" },
    model: { $ref: "#/$defs/EBMModelIntent" },
    training: { $ref: "#/$defs/EBMHyperparameters" },
    resource_profile_id: {
      const: "cpu-ebm-v1",
      default: "cpu-ebm-v1",
      title: "Resource Profile Id",
      type: "string",
    },
  },
  required: ["recipe", "dataset"],
  title: "EBMTrainingIntent",
  type: "object",
};

const REAL_EBM_SUBMIT_EXAMPLE = {
  spec: {
    schema_version: "1",
    recipe: { id: "ebm_poc_replay_v1", version: "1.0.0" },
    dataset: { id: "fdc", version: "v1" },
    model: {
      architecture: "ebm_cnn_v1",
      config: {
        channels: [16, 32],
        kernel_sizes: [
          [3, 3],
          [3, 3],
        ],
        strides: [
          [1, 1],
          [1, 1],
        ],
        features_per_pad: 4,
        dropout: 0.1,
        seed_size: [4, 4],
      },
    },
    training: { epochs: 1, batch_size: 32 },
    resource_profile_id: "cpu-ebm-v1",
  },
  retry_of_job_id: null,
};

describe("FE05-T03: Configuration schema foundation (Builder, MLP & EBM Recipes, Prediction compatibility)", () => {
  it("A2-V11: compiles and validates actual Dataset Builder 2.0.0 request_schema with direct envelope and fixed const protection", () => {
    const prepared = prepareConfigurationSchema({
      schema: REAL_BUILDER_2_0_0_SCHEMA,
      schemaIdentity: "builder:ebm-dataset-builder@2.0.0",
      envelopeMode: "direct",
    });
    expect(prepared.supported).toBe(true);
    if (!prepared.supported) return;

    expect(prepared.structuredForm.supported).toBe(true);

    const draft = createConfigDraftFromExample(
      REAL_BUILDER_EXAMPLE,
      "builder:ebm-dataset-builder@2.0.0",
    );
    expect(evaluateConfigDraft(draft, prepared).canSubmit).toBe(true);

    // Updating a valid configuration field succeeds
    const edited = updateConfigDraftField(draft, prepared, ["configuration", "segment_id"], 7);
    expect(evaluateConfigDraft(edited, prepared).canSubmit).toBe(true);

    // Attempting to edit fixed `builder_version` const is ignored by structured update
    const constAttempt = updateConfigDraftField(edited, prepared, ["builder_version"], "1.0.0");
    expect((constAttempt.parsedValue as Record<string, unknown>)["builder_version"]).toBe("2.0.0");

    // Overwriting fixed const or breaking Digest regex via Raw JSON blocks submission
    const badRaw = updateConfigDraftRawText(
      draft,
      JSON.stringify({ ...REAL_BUILDER_EXAMPLE, builder_version: "1.0.0" }),
    );
    const badEval = evaluateConfigDraft(badRaw, prepared);
    expect(badEval.canSubmit).toBe(false);
    expect(badEval.validationErrors.length).toBeGreaterThan(0);

    // Schema identity mismatch invalidates incompatible draft cleanly
    const staleEval = evaluateConfigDraft(
      createConfigDraftFromExample(REAL_BUILDER_EXAMPLE, "builder:ebm-dataset-builder@1.0.0"),
      prepared,
    );
    expect(staleEval.schemaIdentityMismatch).toBe(true);
    expect(staleEval.canSubmit).toBe(false);
  });

  it("A2-V12 / A2-V14: validates actual MLP and EBM Training Recipe spec_schema with wrapped_spec SubmitRequest envelope and safe Raw JSON fallback", () => {
    // 1. Approved MLP recipe (nn_classifier@1.0.0, architecture mlp_v1): supports structured form + wrapped_spec envelope
    const mlpPrepared = prepareConfigurationSchema({
      schema: REAL_MLP_RECIPE_SPEC_SCHEMA,
      schemaIdentity: "recipe:nn_classifier@1.0.0",
      envelopeMode: "wrapped_spec",
    });
    expect(mlpPrepared.supported).toBe(true);
    if (!mlpPrepared.supported) return;
    expect(mlpPrepared.structuredForm.supported).toBe(true);

    const mlpDraft = createConfigDraftFromExample(
      REAL_MLP_SUBMIT_EXAMPLE,
      "recipe:nn_classifier@1.0.0",
    );
    expect(evaluateConfigDraft(mlpDraft, mlpPrepared).canSubmit).toBe(true);

    // Unexpected top-level field outside { spec, retry_of_job_id } is rejected
    const extraEnvelopeField = updateConfigDraftRawText(
      mlpDraft,
      JSON.stringify({ ...REAL_MLP_SUBMIT_EXAMPLE, unknown_key: true }),
    );
    expect(evaluateConfigDraft(extraEnvelopeField, mlpPrepared).canSubmit).toBe(false);

    // 2. EBM recipe: 2D nested arrays (`kernel_sizes`, `strides`) route cleanly to Validated Raw JSON fallback
    const ebmPrepared = prepareConfigurationSchema({
      schema: REAL_EBM_RECIPE_SPEC_SCHEMA,
      schemaIdentity: "recipe:ebm_poc_replay_v1@1.0.0",
      envelopeMode: "wrapped_spec",
    });
    expect(ebmPrepared.supported).toBe(true);
    if (!ebmPrepared.supported) return;
    expect(ebmPrepared.structuredForm.supported).toBe(false);
    if (!ebmPrepared.structuredForm.supported) {
      expect(ebmPrepared.structuredForm.reason).toContain("kernel_sizes");
    }

    // Validated Raw JSON mode STILL enforces Ajv schema validation strictly!
    const ebmDraft = createConfigDraftFromExample(
      REAL_EBM_SUBMIT_EXAMPLE,
      "recipe:ebm_poc_replay_v1@1.0.0",
    );
    expect(evaluateConfigDraft(ebmDraft, ebmPrepared).canSubmit).toBe(true);

    const invalidEbm = updateConfigDraftRawText(
      ebmDraft,
      JSON.stringify({
        ...REAL_EBM_SUBMIT_EXAMPLE,
        spec: {
          ...REAL_EBM_SUBMIT_EXAMPLE.spec,
          model: {
            architecture: "ebm_cnn_v1",
            config: {
              ...REAL_EBM_SUBMIT_EXAMPLE.spec.model.config,
              dropout: 1.0, // violates exclusiveMaximum: 1
            },
          },
        },
      }),
    );
    expect(evaluateConfigDraft(invalidEbm, ebmPrepared).canSubmit).toBe(false);

    // SSR rendering of ConfigSchemaEditor shows fallback notice and raw JSON editor
    const html = renderToStaticMarkup(
      <ConfigSchemaEditor
        prepared={ebmPrepared}
        draft={ebmDraft}
        onDraftChange={() => undefined}
        title="EBM Training Spec"
      />,
    );
    expect(html).toContain('data-testid="config-schema-editor-raw-fallback-reason"');
    expect(html).toContain('data-testid="config-schema-editor-raw-json-view"');
  });

  it("A2-V13 / A2-V15 / A2-V16 / A2-V17: preserves strict Prediction pattern allowlist, fails closed on unsupported keywords/remote/cyclic refs, and blocks invalid JSON", () => {
    // A2-V13: Prediction schema validator MUST still reject Builder's Key128/Digest patterns
    expect(() =>
      assertSafeRuntimeSchema({
        type: "object",
        properties: { digest: { type: "string", pattern: "^[a-f0-9]{64}$" } },
      }),
    ).toThrow(/explicitly reviewed regular expression patterns/);

    const predPrepared = preparePredictionContract(
      {
        type: "object",
        properties: {
          endpoint_id: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" },
          instances: { type: "array", items: { type: "object", properties: { x: { type: "number" } } } },
        },
        required: ["endpoint_id", "instances"],
      },
      "synthetic-mlp",
      "1",
    );
    expect(predPrepared.supported).toBe(true);

    // A2-V15: Unsupported validator keywords (`format`, `oneOf`, `uniqueItems`, unreviewed regex) fail closed
    for (const badSchema of [
      { type: "object", properties: { email: { type: "string", format: "email" } } },
      { type: "object", properties: { x: { oneOf: [{ type: "string" }, { type: "number" }] } } },
      { type: "object", properties: { tags: { type: "array", uniqueItems: true, items: { type: "string" } } } },
      { type: "object", properties: { evil: { type: "string", pattern: "^(a+)+$" } } },
    ]) {
      const res = prepareConfigurationSchema({
        schema: badSchema,
        schemaIdentity: "test:bad",
        envelopeMode: "direct",
      });
      expect(res.supported).toBe(false);
    }

    // A2-V16: Remote and cyclic `$ref` rejected fail-closed
    const remoteRef = prepareConfigurationSchema({
      schema: { type: "object", properties: { x: { $ref: "https://evil.example/schema.json" } } },
      schemaIdentity: "test:remote",
      envelopeMode: "direct",
    });
    expect(remoteRef.supported).toBe(false);

    const cyclicRef = prepareConfigurationSchema({
      schema: {
        $defs: { A: { type: "object", properties: { self: { $ref: "#/$defs/A" } } } },
        $ref: "#/$defs/A",
      },
      schemaIdentity: "test:cyclic",
      envelopeMode: "direct",
    });
    expect(cyclicRef.supported).toBe(false);

    // A2-V17: Invalid JSON syntax disables submission
    const validPrepared = prepareConfigurationSchema({
      schema: REAL_BUILDER_2_0_0_SCHEMA,
      schemaIdentity: "builder:ebm-dataset-builder@2.0.0",
      envelopeMode: "direct",
    });
    const draft = createConfigDraftFromExample(
      REAL_BUILDER_EXAMPLE,
      "builder:ebm-dataset-builder@2.0.0",
    );
    const brokenJson = updateConfigDraftRawText(draft, "{ not valid json");
    const evalRes = evaluateConfigDraft(brokenJson, validPrepared);
    expect(evalRes.validJson).toBe(false);
    expect(evalRes.canSubmit).toBe(false);
  });

  it("Finding 05: eliminates silent structured input coercion (empty numeric != 0, empty array items & bad booleans rejected, clearing/re-entering updates submission gate)", () => {
    // Direct strict parser invariants
    expect(parseStrictNumericInput("", true).ok).toBe(false);
    expect(parseStrictNumericInput("   ", false).ok).toBe(false);
    expect(parseStrictNumericInput("3.5", true).ok).toBe(false);
    expect(parseStrictNumericInput("42", true)).toEqual({ ok: true, value: 42 });
    expect(parseStrictNumericInput("0.01", false)).toEqual({ ok: true, value: 0.01 });

    expect(parseStrictBooleanToken("true")).toEqual({ ok: true, value: true });
    expect(parseStrictBooleanToken("false")).toEqual({ ok: true, value: false });
    expect(parseStrictBooleanToken("maybe").ok).toBe(false);
    expect(parseStrictBooleanToken("").ok).toBe(false);

    // Comma-separated arrays NEVER silently drop empty entries or coerce invalid booleans to false
    expect(parseStrictScalarArrayInput("16, , 32", "integer").ok).toBe(false);
    expect(parseStrictScalarArrayInput("16,", "integer").ok).toBe(false);
    expect(parseStrictScalarArrayInput("16, abc", "integer").ok).toBe(false);
    expect(parseStrictScalarArrayInput("16, 32", "integer")).toEqual({ ok: true, value: [16, 32] });
    expect(parseStrictScalarArrayInput("true, nope", "boolean").ok).toBe(false);
    expect(parseStrictScalarArrayInput("true, false", "boolean")).toEqual({
      ok: true,
      value: [true, false],
    });

    // End-to-end structured editor interaction: clearing numeric field blocks submit without writing 0,
    // and re-entering a valid value restores submission cleanly.
    const builderPrepared = prepareConfigurationSchema({
      schema: REAL_BUILDER_2_0_0_SCHEMA,
      schemaIdentity: "builder:ebm-dataset-builder@2.0.0",
      envelopeMode: "direct",
    });
    expect(builderPrepared.supported).toBe(true);
    if (!builderPrepared.supported || !builderPrepared.structuredForm.supported) return;

    const configObj = builderPrepared.structuredForm.fields.find(
      (f): f is Extract<ConfigFieldNode, { readonly kind: "object" }> =>
        f.kind === "object" && f.name === "configuration",
    )!;
    const segmentField = configObj.fields.find(
      (f): f is Extract<ConfigFieldNode, { readonly kind: "scalar" }> =>
        f.kind === "scalar" && f.name === "segment_id",
    )!;

    const initialDraft = createConfigDraftFromExample(
      REAL_BUILDER_EXAMPLE,
      "builder:ebm-dataset-builder@2.0.0",
    );
    expect(evaluateConfigDraft(initialDraft, builderPrepared).canSubmit).toBe(true);

    // Clear numeric input to "" -> MUST NOT turn segment_id into 0, MUST disable submit!
    const cleared = applyStructuredInputChange({
      draft: initialDraft,
      prepared: builderPrepared,
      node: segmentField,
      rawValue: "",
    });
    expect(cleared.preservedRawText).toBe("");
    const parsedAfterClear = cleared.nextDraft.parsedValue as { configuration: { segment_id: number } };
    expect(parsedAfterClear.configuration.segment_id).toBe(1); // NOT coerced to 0!
    const evalCleared = evaluateConfigDraft(cleared.nextDraft, builderPrepared);
    expect(evalCleared.canSubmit).toBe(false);
    expect(evalCleared.validationErrors.some((e) => e.includes("segment_id"))).toBe(true);

    // SSR rendering shows inline field error and invalid status while incomplete
    const incompleteHtml = renderToStaticMarkup(
      <ConfigSchemaEditor
        prepared={builderPrepared}
        draft={cleared.nextDraft}
        onDraftChange={() => undefined}
      />,
    );
    expect(incompleteHtml).toContain("Integer value is required");
    expect(incompleteHtml).toContain("invalid");

    // Re-enter valid integer "12" -> clears error and re-enables submission!
    const reentered = applyStructuredInputChange({
      draft: cleared.nextDraft,
      prepared: builderPrepared,
      node: segmentField,
      rawValue: "12",
    });
    const parsedAfterReenter = reentered.nextDraft.parsedValue as {
      configuration: { segment_id: number };
    };
    expect(parsedAfterReenter.configuration.segment_id).toBe(12);
    expect(evaluateConfigDraft(reentered.nextDraft, builderPrepared).canSubmit).toBe(true);
  });

  const pythonBin = process.env["ML_PYTHON_BIN"]?.trim() ?? "";
  const requirePythonSchemaVerification =
    process.env["REQUIRE_PYTHON_SCHEMA_VERIFICATION"] === "1";

  it.skipIf(!pythonBin && !requirePythonSchemaVerification)(
    "F07-R1 [source-contract]: verifies actual repository Builder (1.0.0 & 2.0.0) and Training Recipe (nn_classifier@1.0.0 & ebm_poc_replay_v1@1.0.0) discovery schemas and submit_examples",
    () => {
      if (!pythonBin) {
        throw new Error(
          "REQUIRE_PYTHON_SCHEMA_VERIFICATION=1 requires ML_PYTHON_BIN pointing to a Python interpreter with repository backend dependencies.",
        );
      }

      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const script = `
import json
from types import SimpleNamespace
from src.api.datasets.build_jobs import builder, builders
from src.api.training_discovery import recipe_version, recipes
from src.application.training.service import TrainingService
from src.domain.ml import Actor
from src.infrastructure.datasets.ml_recipes import ApprovedRecipeResolver

actor = Actor(
    tenant_id="tenant-alpha",
    actor_id="contract-verifier",
    permissions=frozenset({"ml:dataset:manage", "ml:train"}),
)

builder_summaries = builders(actor)
builder_details = {
    f"{item.builder_id}@{item.builder_version}": builder(
        item.builder_id, item.builder_version, actor
    ).model_dump()
    for item in builder_summaries
}

resolver = ApprovedRecipeResolver(
    code_revision="source-contract-check",
    image_digest="sha256:" + "0" * 64,
    catalog=SimpleNamespace(),
)
training_service = TrainingService(
    repository=SimpleNamespace(),
    recipes=resolver,
)
services = SimpleNamespace(training=training_service)

recipe_summaries = recipes(actor, services)
recipe_details = {
    f"{item.recipe.id}@{item.recipe.version}": recipe_version(
        item.recipe.id, item.recipe.version, actor, services
    ).model_dump()
    for item in recipe_summaries
}

print(json.dumps({
    "builders": builder_details,
    "recipes": recipe_details,
}))
`;

      const raw = execFileSync(pythonBin, ["-c", script], {
        cwd: repoRoot,
        env: { ...process.env, PYTHONPATH: repoRoot },
        encoding: "utf-8",
      });

      const discovered = JSON.parse(raw) as {
        builders: Record<
          string,
          {
            builder_id: string;
            builder_version: string;
            input_schema_version: string;
            input_roles: string[];
            request_schema: Record<string, unknown>;
            submit_example: Record<string, unknown>;
          }
        >;
        recipes: Record<
          string,
          {
            recipe: { id: string; version: string };
            architecture: string;
            resource_profile_id: string;
            dataset_schema_version: string | null;
            feature_shape: number[];
            evaluation_policy_configurable: boolean;
            spec_schema: Record<string, unknown>;
            submit_example: Record<string, unknown>;
          }
        >;
      };

      // 1. Both existing EBM Builder versions must be discovered directly from build_jobs.builders()
      expect(Object.keys(discovered.builders).sort()).toEqual([
        "ebm-dataset-builder@1.0.0",
        "ebm-dataset-builder@2.0.0",
      ]);

      for (const builderKey of ["ebm-dataset-builder@1.0.0", "ebm-dataset-builder@2.0.0"] as const) {
        const detail = discovered.builders[builderKey]!;
        expect(detail.input_roles).toEqual(["fdc", "wafer"]);
        const workspacePrepared = prepareBuilderSchema(detail as DatasetBuilderDetail);
        expect(workspacePrepared.supported && workspacePrepared.structuredForm.supported).toBe(true);
        expect(evaluateConfigDraft(
          createConfigDraftFromExample(detail.submit_example, workspacePrepared.schemaIdentity),
          workspacePrepared,
        ).canSubmit).toBe(true);

        const prepared = prepareConfigurationSchema({
          schema: detail.request_schema,
          schemaIdentity: `source-contract:builder:${builderKey}`,
          envelopeMode: "direct",
        });
        expect(prepared.supported).toBe(true);
        if (!prepared.supported) continue;
        expect(prepared.structuredForm.supported).toBe(true);

        const draft = createConfigDraftFromExample(
          detail.submit_example,
          `source-contract:builder:${builderKey}`,
        );
        expect(evaluateConfigDraft(draft, prepared).canSubmit).toBe(true);

        // Negative check: mutating const builder_version fails Ajv validation
        const wrongVersion = updateConfigDraftRawText(
          draft,
          JSON.stringify({
            ...detail.submit_example,
            builder_version: detail.builder_version === "1.0.0" ? "2.0.0" : "1.0.0",
          }),
        );
        expect(evaluateConfigDraft(wrongVersion, prepared).canSubmit).toBe(false);
      }

      // 2. Approved training recipes: nn_classifier@1.0.0 (architecture mlp_v1) and ebm_poc_replay_v1@1.0.0 (architecture ebm_cnn_v1)
      expect(Object.keys(discovered.recipes).sort()).toEqual([
        "ebm_poc_replay_v1@1.0.0",
        "nn_classifier@1.0.0",
      ]);

      const mlpDetail = discovered.recipes["nn_classifier@1.0.0"]!;
      expect(mlpDetail.recipe).toEqual({ id: "nn_classifier", version: "1.0.0" });
      expect(mlpDetail.architecture).toBe("mlp_v1");
      expect(mlpDetail.resource_profile_id).toBe("cpu-small-v1");
      expect(mlpDetail.evaluation_policy_configurable).toBe(false);

      const mlpPrepared = prepareConfigurationSchema({
        schema: mlpDetail.spec_schema,
        schemaIdentity: "source-contract:recipe:nn_classifier@1.0.0",
        envelopeMode: "wrapped_spec",
      });
      expect(mlpPrepared.supported).toBe(true);
      if (mlpPrepared.supported) {
        expect(mlpPrepared.structuredForm.supported).toBe(true);
        const mlpDraft = createConfigDraftFromExample(
          mlpDetail.submit_example,
          "source-contract:recipe:nn_classifier@1.0.0",
        );
        expect(evaluateConfigDraft(mlpDraft, mlpPrepared).canSubmit).toBe(true);

        // Negative check: confusing architecture id ("mlp_v1") with recipe id ("nn_classifier") MUST fail validation!
        const confusedRecipeId = updateConfigDraftRawText(
          mlpDraft,
          JSON.stringify({
            ...mlpDetail.submit_example,
            spec: {
              ...(mlpDetail.submit_example["spec"] as Record<string, unknown>),
              recipe: { id: "mlp_v1", version: "1.0.0" },
            },
          }),
        );
        expect(evaluateConfigDraft(confusedRecipeId, mlpPrepared).canSubmit).toBe(false);
      }

      const ebmDetail = discovered.recipes["ebm_poc_replay_v1@1.0.0"]!;
      expect(ebmDetail.recipe).toEqual({ id: "ebm_poc_replay_v1", version: "1.0.0" });
      expect(ebmDetail.architecture).toBe("ebm_cnn_v1");
      expect(ebmDetail.resource_profile_id).toBe("cpu-ebm-v1");
      expect(ebmDetail.evaluation_policy_configurable).toBe(true);
      expect(ebmDetail.dataset_schema_version).toBeTruthy();

      const ebmPrepared = prepareConfigurationSchema({
        schema: ebmDetail.spec_schema,
        schemaIdentity: "source-contract:recipe:ebm_poc_replay_v1@1.0.0",
        envelopeMode: "wrapped_spec",
      });
      expect(ebmPrepared.supported).toBe(true);
      if (ebmPrepared.supported) {
        expect(ebmPrepared.structuredForm.supported).toBe(false);
        const ebmDraft = createConfigDraftFromExample(
          ebmDetail.submit_example,
          "source-contract:recipe:ebm_poc_replay_v1@1.0.0",
        );
        expect(evaluateConfigDraft(ebmDraft, ebmPrepared).canSubmit).toBe(true);

        // Negative check: extra unknown property inside spec fails Ajv strict validation
        const extraSpecProp = updateConfigDraftRawText(
          ebmDraft,
          JSON.stringify({
            ...ebmDetail.submit_example,
            spec: {
              ...(ebmDetail.submit_example["spec"] as Record<string, unknown>),
              unexpected_field: 1,
            },
          }),
        );
        expect(evaluateConfigDraft(extraSpecProp, ebmPrepared).canSubmit).toBe(false);
      }
      for (const detail of [mlpDetail, ebmDetail]) {
        const recipe = detail as unknown as TrainingRecipeDetail;
        const prepared = prepareTrainingSchema(recipe);
        expect(prepared.supported && prepared.structuredForm.supported).toBe(recipe.architecture === "mlp_v1");
        const { spec } = recipe.submit_example;
        const pinned = { kind: "dataset_version", dataset_id: "synthetic", version: "v1", content_digest: "a".repeat(64) } as const;
        const request = { spec: { ...spec, dataset: { id: pinned.dataset_id, version: pinned.version } } };
        const draft = createConfigDraftFromExample(request, prepared.schemaIdentity);
        const check = (candidate: typeof draft) => validateTrainingDraft(candidate, prepared, recipe, pinned, recipe.resource_profile_id, undefined);
        expect(check(draft).request).toEqual(request);
        const { model, training } = request.spec;
        if (!model?.config || !training) throw new Error("Expected materialized recipe defaults");
        const admittedSpec: TrainingJobSpec = {
          ...request.spec, model, training, job_id: "job-review", spec_digest: "b".repeat(64),
          dataset: { ...request.spec.dataset, content_digest: pinned.content_digest },
          evaluation_policy: recipe.evaluation_policy, feature_schema_version: recipe.input_schema_version,
          output_contract_version: recipe.output_schema_version, retry_of_job_id: null,
        };
        const evidence = { request, datasetDigest: pinned.content_digest };
        expect(matchesTrainingSpec(admittedSpec, evidence)).toBe(true);
        const partialModel = model.architecture === "ebm_cnn_v1" ?
          {
            architecture: model.architecture,
            config: {
              kernel_sizes: model.config.kernel_sizes, dropout: model.config.dropout,
              features_per_pad: model.config.features_per_pad,
            },
          } :
          { architecture: model.architecture, config: {} };
        const partial = updateConfigDraftRawText(draft, JSON.stringify({
          spec: { ...request.spec, model: partialModel, training: { learning_rate: training.learning_rate } },
        }));
        const partialRequest = check(partial).request;
        if (!partialRequest) throw new Error("Expected a valid request with omitted defaults");
        expect(matchesTrainingSpec(admittedSpec, { ...evidence, request: partialRequest })).toBe(true);
        expect(matchesTrainingSpec({ ...admittedSpec, training: { ...training, epochs: training.epochs! + 1 } }, evidence)).toBe(false);
        expect(matchesTrainingSpec({ ...admittedSpec, training: { ...training, learning_rate: 0.025 } }, evidence)).toBe(false);
        const changedModel = model.architecture === "ebm_cnn_v1" ?
          { ...model, config: { ...model.config, kernel_sizes: [[1, 3], [3, 3]] } } :
          { ...model, config: { ...model.config, hidden_units: [...model.config.hidden_units!].reverse() } };
        expect(matchesTrainingSpec({ ...admittedSpec, model: changedModel }, evidence)).toBe(false);
        expect(matchesTrainingSpec({ ...admittedSpec, schema_version: "2" }, evidence)).toBe(false);
        expect(matchesTrainingSpec({ ...admittedSpec, recipe: { ...admittedSpec.recipe, version: "2.0.0" } }, evidence)).toBe(false);
        expect(matchesTrainingSpec({ ...admittedSpec, dataset: { ...admittedSpec.dataset, content_digest: "c".repeat(64) } }, evidence)).toBe(false);
        const tamperedDataset = updateConfigDraftRawText(draft, JSON.stringify({
          spec: { ...request.spec, dataset: { id: "alternate", version: "v1" } },
        }));
        expect(check(tamperedDataset).request).toBeUndefined();
        if (request.spec.model?.architecture === "ebm_cnn_v1") {
          const invalidLayers = updateConfigDraftRawText(draft, JSON.stringify({
            spec: { ...request.spec, model: { ...request.spec.model, config: { ...request.spec.model.config, strides: [[1, 1]] } } },
          }));
          expect(check(invalidLayers).error).toContain("one two-dimensional kernel and stride");
          const overrides = updateConfigDraftRawText(draft, JSON.stringify({
            spec: { ...request.spec, evaluation_policy: "unapproved" },
          }));
          expect(check(overrides).request).toBeUndefined();
        }
      }
    },
  );
});
