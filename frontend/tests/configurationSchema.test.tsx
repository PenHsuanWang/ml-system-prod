import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  createConfigDraftFromExample,
  evaluateConfigDraft,
  prepareConfigurationSchema,
  updateConfigDraftField,
  updateConfigDraftRawText,
} from "../src/shared/schema/configurationSchema";
import { assertSafeRuntimeSchema, preparePredictionContract } from "../src/shared/schema/predictionSchema";
import { ConfigSchemaEditor } from "../src/shared/ui/ConfigSchemaEditor";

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
      const: { id: "mlp_v1", version: "1.0.0" },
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
    recipe: { id: "mlp_v1", version: "1.0.0" },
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
    // 1. MLP recipe: supports structured form + wrapped_spec envelope
    const mlpPrepared = prepareConfigurationSchema({
      schema: REAL_MLP_RECIPE_SPEC_SCHEMA,
      schemaIdentity: "recipe:mlp_v1@1.0.0",
      envelopeMode: "wrapped_spec",
    });
    expect(mlpPrepared.supported).toBe(true);
    if (!mlpPrepared.supported) return;
    expect(mlpPrepared.structuredForm.supported).toBe(true);

    const mlpDraft = createConfigDraftFromExample(
      REAL_MLP_SUBMIT_EXAMPLE,
      "recipe:mlp_v1@1.0.0",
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
});
