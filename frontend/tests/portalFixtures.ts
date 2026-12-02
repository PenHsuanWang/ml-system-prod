/** Synthetic MLP & EBM EndpointDetail fixtures for Portal unit and behavior tests. */

import type { EndpointDetail } from "../src/api/prediction/client";

export const EBM_SIGNAL_ORDER = [
  "HeadPressureZone1",
  "HeadPressureZone2",
  "HeadPressureZone3",
  "HeadPressureZone4",
  "HeadPressureZone5",
  "PadCondDownForce",
  "PadConditionerSweepTorque",
] as const;

export const EBM_PAD_ORDER = ["P1", "P2", "P3", "P4"] as const;

function makeEbmTensor(): number[][][][] {
  return Array.from({ length: 7 }, () =>
    Array.from({ length: 4 }, () =>
      Array.from({ length: 9 }, () => Array.from({ length: 31 }, () => 0)),
    ),
  );
}

export function makeSyntheticEbmEndpointDetail(
  overrides: Partial<EndpointDetail> = {},
): EndpointDetail {
  const example = {
    endpoint_id: "synthetic-ebm",
    schema_version: "ebm-spectrogram-input-v1",
    signal_order: [...EBM_SIGNAL_ORDER],
    pad_order: [...EBM_PAD_ORDER],
    instances: [{ features: makeEbmTensor() }],
  };
  const inputSchema = {
    type: "object",
    additionalProperties: false,
    required: ["schema_version", "endpoint_id", "signal_order", "pad_order", "instances"],
    properties: {
      schema_version: { const: "ebm-spectrogram-input-v1", type: "string" },
      endpoint_id: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" },
      signal_order: { type: "array", items: { type: "string" }, minItems: 7, maxItems: 7 },
      pad_order: { type: "array", items: { type: "string" }, minItems: 4, maxItems: 4 },
      instances: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        items: { $ref: "#/$defs/EBMInstance" },
      },
    },
    $defs: {
      EBMInstance: {
        type: "object",
        additionalProperties: false,
        required: ["features"],
        properties: {
          features: {
            type: "array",
            minItems: 7,
            maxItems: 7,
            items: {
              type: "array",
              minItems: 4,
              maxItems: 4,
              items: {
                type: "array",
                minItems: 9,
                maxItems: 9,
                items: {
                  type: "array",
                  minItems: 31,
                  maxItems: 31,
                  items: { type: "number" },
                },
              },
            },
          },
        },
      },
    },
  };

  return {
    endpoint_id: "synthetic-ebm",
    display_name: "Synthetic EBM Spectrogram Model",
    purpose: "Synthetic EBM anomaly scoring over precomputed CMP spectrograms.",
    registered_model: "synthetic-ebm-cnn",
    model_version: "1",
    generation: 2,
    route_revision: 5,
    route_state: "active",
    readiness: "unknown",
    contract_status: "complete",
    input_schema_version: "ebm-spectrogram-input-v1",
    detail_url: "/gateway/api/v1/prediction/endpoints/synthetic-ebm",
    predict_url: "/gateway/api/v1/prediction/predict",
    observed_at: 1_700_000_000,
    deployment_id: "dep-ebm-001",
    model_binding_id: "bind-ebm-001",
    request_example: example,
    manifest_digest: "a".repeat(64),
    contract_digest: "b".repeat(64),
    usage_revision: 1,
    usage: {
      applicable_conditions: "Precomputed [7,4,9,31] spectrograms using approved STFT config.",
      audience: "Authorized tenant data scientists and application engineers.",
    },
    contract: {
      contract_version: "prediction-contract-v1",
      input_schema_version: "ebm-spectrogram-input-v1",
      output_schema_version: "ebm-neural-output-v1",
      input_schema: inputSchema,
      output_schema: { type: "object" },
      request_example: example,
      input_units: { features: null },
      limits: { max_batch: 16, max_body_bytes: 8_388_608 },
      preprocessing: {
        strategy: "zscore",
        fit_split: "train",
        applied_by: "serving",
        feature_schema_version: "ebm-feature-snapshot-v1",
        caller_input: "Precomputed spectrogram with required signal/pad order.",
      },
      output_semantics: {
        score_kind: "uncalibrated_latent_mean_plus_std",
        sigma_kind: "latent_std",
        risk_z: "raw",
        latent_dim: 8,
        calibrated: false,
      },
      registry_backend: "mlflow",
    },
    ...overrides,
  };
}

export function makeSyntheticMlpEndpointDetail(
  overrides: Partial<EndpointDetail> = {},
): EndpointDetail {
  const example = {
    endpoint_id: "synthetic-mlp",
    schema_version: "1",
    instances: [{ features: { sensor_a: 0.25, sensor_b: -0.15 } }],
  };
  const inputSchema = {
    type: "object",
    additionalProperties: false,
    required: ["endpoint_id", "schema_version", "instances"],
    properties: {
      endpoint_id: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" },
      schema_version: { const: "1", type: "string" },
      instances: {
        type: "array",
        minItems: 1,
        maxItems: 128,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["features"],
          properties: {
            features: {
              type: "object",
              additionalProperties: false,
              required: ["sensor_a", "sensor_b"],
              properties: {
                sensor_a: { type: "number", minimum: -100, maximum: 100 },
                sensor_b: { type: "number", minimum: -100, maximum: 100 },
              },
            },
          },
        },
      },
    },
  };

  return {
    endpoint_id: "synthetic-mlp",
    display_name: "Synthetic MLP Classifier",
    purpose: "Synthetic two-sensor binary classifier.",
    registered_model: "synthetic-mlp-model",
    model_version: "3",
    generation: 1,
    route_revision: 2,
    route_state: "active",
    readiness: "unknown",
    contract_status: "complete",
    input_schema_version: "1",
    detail_url: "/gateway/api/v1/prediction/endpoints/synthetic-mlp",
    predict_url: "/gateway/api/v1/prediction/predict",
    observed_at: 1_700_000_000,
    deployment_id: "dep-mlp-001",
    model_binding_id: "bind-mlp-001",
    request_example: example,
    manifest_digest: "c".repeat(64),
    contract_digest: "d".repeat(64),
    usage_revision: 1,
    usage: { notes: "Synthetic reference endpoint." },
    contract: {
      contract_version: "prediction-contract-v1",
      input_schema_version: "1",
      output_schema_version: "1",
      input_schema: inputSchema,
      output_schema: { type: "object" },
      request_example: example,
      input_units: { sensor_a: null, sensor_b: null },
      limits: { max_batch: 128, max_body_bytes: 8_388_608 },
      preprocessing: {
        strategy: "standard_scaler",
        fit_split: "train",
        applied_by: "serving",
        feature_schema_version: "1",
      },
      output_semantics: {
        score_kind: "uncalibrated_softmax",
        labels: ["negative", "positive"],
        calibrated: false,
      },
      registry_backend: "local",
    },
    ...overrides,
  };
}
