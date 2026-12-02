/**
 * Pure, workload-independent helpers for the Model Service Portal (FE-PR06):
 * - Dynamic tensor/array shape inspection derived from actual runtime JSON Schemas & payloads
 * - Actual prediction result classification (EBM neural output, MLP classification, generic)
 * - Sanitized, placeholder-only integration examples (never embeds bearer tokens or internal URLs)
 * - Deterministic formatting helpers for byte limits and UTC observation timestamps
 */

import type { EndpointDetail } from "../../api/prediction/client";
import { resolveLocalSchemaRef } from "../../shared/schema/predictionSchema";

export interface TensorContractSummary {
  readonly schemaVersion: string | null;
  readonly expectedDimensions: readonly number[];
  readonly elementsPerSample: number | null;
  readonly observedInstanceCount: number | null;
  readonly observedSampleDimensions: readonly number[] | null;
  readonly signalOrder: readonly string[] | null;
  readonly padOrder: readonly string[] | null;
  readonly maxBatch: number | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Inspect a nested fixed-size array schema (such as EBM's `[7, 4, 9, 31]` spectrogram)
 * strictly from the runtime `input_schema` without hardcoding workload constants.
 */
function extractNestedArrayDimensions(
  root: Record<string, unknown>,
  node: Record<string, unknown>,
  maxDepth = 8,
): number[] {
  const dims: number[] = [];
  let current: Record<string, unknown> = node;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    let resolved: Record<string, unknown>;
    try {
      resolved = resolveLocalSchemaRef(root, current);
    } catch {
      break;
    }
    if (resolved["type"] !== "array") {
      break;
    }
    const minItems = typeof resolved["minItems"] === "number" ? resolved["minItems"] : null;
    const maxItems = typeof resolved["maxItems"] === "number" ? resolved["maxItems"] : null;
    if (minItems !== null && maxItems !== null && minItems === maxItems) {
      dims.push(minItems);
    } else if (maxItems !== null) {
      dims.push(maxItems);
    } else {
      break;
    }
    if (!isPlainObject(resolved["items"])) {
      break;
    }
    current = resolved["items"];
  }
  return dims;
}

function inspectArrayDimensions(value: unknown, maxDepth = 8): number[] {
  const dims: number[] = [];
  let current: unknown = value;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!Array.isArray(current)) {
      break;
    }
    dims.push(current.length);
    if (current.length === 0) {
      break;
    }
    current = current[0];
  }
  return dims;
}

function asStringList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  if (!value.every((entry) => typeof entry === "string")) {
    return null;
  }
  return value;
}

/**
 * Derive a read-only tensor/array payload summary purely from the published runtime contract
 * and optional parsed request payload. Returns `null` when the contract does not use nested
 * array/tensor features (e.g. scalar MLP inputs).
 */
export function deriveTensorContractSummary(
  detail: EndpointDetail,
  parsedPayload: unknown = detail.request_example,
): TensorContractSummary | null {
  const inputSchema = detail.contract?.input_schema;
  if (!isPlainObject(inputSchema)) {
    return null;
  }
  const props = inputSchema["properties"];
  if (!isPlainObject(props) || !isPlainObject(props["instances"])) {
    return null;
  }

  let instancesSchema: Record<string, unknown>;
  try {
    instancesSchema = resolveLocalSchemaRef(inputSchema, props["instances"]);
  } catch {
    return null;
  }
  if (instancesSchema["type"] !== "array" || !isPlainObject(instancesSchema["items"])) {
    return null;
  }

  let itemSchema: Record<string, unknown>;
  try {
    itemSchema = resolveLocalSchemaRef(inputSchema, instancesSchema["items"]);
  } catch {
    return null;
  }
  const itemProps = itemSchema["properties"];
  if (!isPlainObject(itemProps) || !isPlainObject(itemProps["features"])) {
    return null;
  }

  let featuresSchema: Record<string, unknown>;
  try {
    featuresSchema = resolveLocalSchemaRef(inputSchema, itemProps["features"]);
  } catch {
    return null;
  }
  if (featuresSchema["type"] !== "array") {
    return null;
  }

  const expectedDimensions = extractNestedArrayDimensions(inputSchema, featuresSchema);
  const elementsPerSample =
    expectedDimensions.length > 0
      ? expectedDimensions.reduce((acc, dim) => acc * dim, 1)
      : null;

  const payloadObj = isPlainObject(parsedPayload) ? parsedPayload : null;
  const exampleObj = isPlainObject(detail.request_example) ? detail.request_example : null;

  const instancesVal = payloadObj?.["instances"];
  const observedInstanceCount = Array.isArray(instancesVal) ? instancesVal.length : null;
  let observedSampleDimensions: number[] | null = null;
  if (Array.isArray(instancesVal) && instancesVal.length > 0 && isPlainObject(instancesVal[0])) {
    const firstFeatures = instancesVal[0]["features"];
    if (Array.isArray(firstFeatures)) {
      observedSampleDimensions = inspectArrayDimensions(firstFeatures);
    }
  }

  const signalOrder =
    asStringList(payloadObj?.["signal_order"]) ?? asStringList(exampleObj?.["signal_order"]);
  const padOrder =
    asStringList(payloadObj?.["pad_order"]) ?? asStringList(exampleObj?.["pad_order"]);

  const maxBatch =
    typeof detail.contract?.limits?.["max_batch"] === "number"
      ? detail.contract.limits["max_batch"]
      : typeof instancesSchema["maxItems"] === "number"
        ? instancesSchema["maxItems"]
        : null;

  return {
    schemaVersion: detail.contract?.input_schema_version ?? detail.input_schema_version ?? null,
    expectedDimensions,
    elementsPerSample,
    observedInstanceCount,
    observedSampleDimensions,
    signalOrder,
    padOrder,
    maxBatch,
  };
}

export interface EbmPredictionRow {
  readonly kind: "ebm";
  readonly index: number;
  readonly mu: number;
  readonly sigma: number;
  readonly raw_nn_score: number;
  readonly score_kind: string;
  readonly latent: readonly number[];
}

export interface MlpPredictionRow {
  readonly kind: "mlp";
  readonly index: number;
  readonly class_id: number;
  readonly label: string;
  readonly score: number;
  readonly score_kind: string;
}

export interface GenericPredictionRow {
  readonly kind: "generic";
  readonly index: number;
  readonly fields: readonly (readonly [string, unknown])[];
}

export type ClassifiedPredictionRow =
  | EbmPredictionRow
  | MlpPredictionRow
  | GenericPredictionRow;

/**
 * Inspect actual prediction output items returned by the Gateway without assuming
 * every workload returns the same structure.
 */
export function classifyPredictionRows(
  predictions: readonly unknown[],
): readonly ClassifiedPredictionRow[] {
  return predictions.map((item, index): ClassifiedPredictionRow => {
    if (isPlainObject(item)) {
      if (
        typeof item["mu"] === "number" &&
        Number.isFinite(item["mu"]) &&
        typeof item["sigma"] === "number" &&
        Number.isFinite(item["sigma"]) &&
        typeof item["raw_nn_score"] === "number" &&
        Number.isFinite(item["raw_nn_score"]) &&
        Array.isArray(item["latent"]) &&
        item["latent"].every((v) => typeof v === "number" && Number.isFinite(v))
      ) {
        return {
          kind: "ebm",
          index,
          mu: item["mu"],
          sigma: item["sigma"],
          raw_nn_score: item["raw_nn_score"],
          score_kind:
            typeof item["score_kind"] === "string"
              ? item["score_kind"]
              : "uncalibrated_latent_mean_plus_std",
          latent: item["latent"] as number[],
        };
      }

      if (
        typeof item["class_id"] === "number" &&
        typeof item["label"] === "string" &&
        typeof item["score"] === "number" &&
        Number.isFinite(item["score"])
      ) {
        return {
          kind: "mlp",
          index,
          class_id: item["class_id"],
          label: item["label"],
          score: item["score"],
          score_kind:
            typeof item["score_kind"] === "string"
              ? item["score_kind"]
              : "uncalibrated_softmax",
        };
      }

      return {
        kind: "generic",
        index,
        fields: Object.entries(item),
      };
    }

    return {
      kind: "generic",
      index,
      fields: [["value", item]],
    };
  });
}

export function formatUtcTimestamp(unixSeconds: number | null | undefined): string {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds)) {
    return "unspecified";
  }
  return new Date(unixSeconds * 1000).toISOString();
}

export function formatByteLimit(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) {
    return "unspecified";
  }
  if (bytes >= 1_048_576 && bytes % 1_048_576 === 0) {
    return `${bytes / 1_048_576} MiB (${bytes.toLocaleString("en-US")} bytes)`;
  }
  if (bytes >= 1_024 && bytes % 1_024 === 0) {
    return `${bytes / 1_024} KiB (${bytes.toLocaleString("en-US")} bytes)`;
  }
  return `${bytes.toLocaleString("en-US")} bytes`;
}

export interface SanitizedIntegrationSnippets {
  readonly predictPath: string;
  readonly curlExample: string;
  readonly fetchExample: string;
  readonly requestExampleJson: string | null;
  readonly usesFilePayloadReference: boolean;
}

const INLINE_SNIPPET_CHAR_LIMIT = 2_000;

/**
 * Generate sanitized, placeholder-only HTTP integration examples grounded in the
 * authoritative `EndpointDetail`. Never embeds real tokens, corporate hostnames,
 * or internal Serving URLs.
 */
export function buildSanitizedIntegrationSnippets(
  detail: EndpointDetail,
): SanitizedIntegrationSnippets {
  const predictPath = detail.predict_url;
  const hasExample = detail.contract_status === "complete" && detail.request_example !== null;
  const requestExampleJson = hasExample
    ? JSON.stringify(detail.request_example, null, 2)
    : null;
  const compactExampleJson = hasExample ? JSON.stringify(detail.request_example) : null;
  const usesFilePayloadReference =
    compactExampleJson !== null && compactExampleJson.length > INLINE_SNIPPET_CHAR_LIMIT;

  const curlBodyLines = !hasExample
    ? `  -d '{"endpoint_id":"${detail.endpoint_id}","note":"Publish a complete technical contract first"}'`
    : usesFilePayloadReference
      ? `  --data-binary @request.json`
      : `  -d '${compactExampleJson}'`;

  const curlExample = [
    `# Obtain <ACCESS_TOKEN> separately via POST <PLATFORM_ORIGIN>/mgmt/api/v1/identity/login`,
    `# Account requires the ml:predict permission within your tenant.`,
    ...(usesFilePayloadReference
      ? [`# Save the synthetic request payload below to request.json before running.`]
      : []),
    `curl -sS -X POST "<PLATFORM_ORIGIN>${predictPath}" \\`,
    `  -H "Authorization: Bearer <ACCESS_TOKEN>" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "X-Request-ID: <OPTIONAL_CORRELATION_ID>" \\`,
    curlBodyLines,
  ].join("\n");

  const fetchBodyExpr = !hasExample
    ? `JSON.stringify({ /* Complete published technical contract required */ })`
    : usesFilePayloadReference
      ? `JSON.stringify(syntheticRequestPayload)`
      : `JSON.stringify(${requestExampleJson})`;

  const fetchExample = [
    `// Use a separately obtained bearer token; never hardcode credentials in client code.`,
    `const response = await fetch(\`\${platformOrigin}${predictPath}\`, {`,
    `  method: "POST",`,
    `  headers: {`,
    `    Authorization: \`Bearer \${accessToken}\`,`,
    `    "Content-Type": "application/json",`,
    `    "X-Request-ID": correlationId,`,
    `  },`,
    `  body: ${fetchBodyExpr},`,
    `});`,
    `// Never blindly retry POST /predict; inspect status, request_id, and provenance.`,
    `const result = await response.json();`,
  ].join("\n");

  return {
    predictPath,
    curlExample,
    fetchExample,
    requestExampleJson,
    usesFilePayloadReference,
  };
}
