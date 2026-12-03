/**
 * Pure, workload-independent helpers for the Model Service Portal (FE-PR06):
 * - Fixed vs. variable tensor/array schema inspection derived strictly from runtime JSON Schemas (B1-F05)
 * - Contract-grounded prediction result classification without fabricating missing score_kind (B1-F04)
 * - Sanitized, shell-safe placeholder-only integration snippets for complete contracts only (B1-F03)
 * - Deterministic formatting helpers for byte limits and UTC observation timestamps
 */

import type { EndpointDetail } from "../../api/prediction/client";
import { resolveLocalSchemaRef } from "../../shared/schema/predictionSchema";

export type TensorAxisSpec =
  | { readonly kind: "fixed"; readonly size: number }
  | { readonly kind: "range"; readonly min: number | null; readonly max: number | null }
  | { readonly kind: "unknown" };

export interface ObservedSampleShape {
  /** Lengths along the first-element path of the first sample (`sample[0][0]...`). */
  readonly firstPathDimensions: readonly number[];
  /** True only if all visited sibling arrays at each depth have identical length and nesting. */
  readonly uniform: boolean;
  /** True if the sample exceeded the bounded inspection node budget before exhausting all siblings. */
  readonly truncatedCheck: boolean;
}

export interface TensorContractSummary {
  readonly schemaVersion: string | null;
  readonly axisSpecs: readonly TensorAxisSpec[];
  /** Non-null ONLY when every schema axis establishes a fixed size (`minItems === maxItems`). */
  readonly fixedShape: readonly number[] | null;
  /** Non-null ONLY when `fixedShape` is established across all axes. */
  readonly elementsPerSample: number | null;
  readonly observedInstanceCount: number | null;
  readonly observedFirstSample: ObservedSampleShape | null;
  readonly signalOrder: readonly string[] | null;
  readonly padOrder: readonly string[] | null;
  readonly maxBatch: number | null;
}

const MAX_TENSOR_INSPECT_DEPTH = 8;
const MAX_TENSOR_INSPECT_NODES = 25_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Inspect nested array schema axes without fabricating fixed dimensions from `maxItems` alone (B1-F05).
 */
function extractNestedArrayAxes(
  root: Record<string, unknown>,
  node: Record<string, unknown>,
  maxDepth = MAX_TENSOR_INSPECT_DEPTH,
): TensorAxisSpec[] {
  const axes: TensorAxisSpec[] = [];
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
    const minItems =
      typeof resolved["minItems"] === "number" && Number.isInteger(resolved["minItems"])
        ? resolved["minItems"]
        : null;
    const maxItems =
      typeof resolved["maxItems"] === "number" && Number.isInteger(resolved["maxItems"])
        ? resolved["maxItems"]
        : null;

    if (minItems !== null && maxItems !== null && minItems === maxItems) {
      axes.push({ kind: "fixed", size: minItems });
    } else if (minItems !== null || maxItems !== null) {
      axes.push({ kind: "range", min: minItems, max: maxItems });
    } else {
      axes.push({ kind: "unknown" });
    }

    if (!isPlainObject(resolved["items"])) {
      break;
    }
    current = resolved["items"];
  }
  return axes;
}

export function formatTensorAxisSpec(axis: TensorAxisSpec): string {
  if (axis.kind === "fixed") {
    return String(axis.size);
  }
  if (axis.kind === "range") {
    if (axis.min !== null && axis.max !== null) {
      return `${axis.min}..${axis.max}`;
    }
    if (axis.min !== null) {
      return `>=${axis.min}`;
    }
    if (axis.max !== null) {
      return `<=${axis.max}`;
    }
  }
  return "unknown";
}

export function formatTensorAxisSpecs(axes: readonly TensorAxisSpec[]): string {
  return `[${axes.map(formatTensorAxisSpec).join(", ")}]`;
}

/**
 * Inspect the first sample's nested array shape and check sibling uniformity within a
 * bounded traversal budget so ragged/irregular arrays are never reported as uniform (B1-F05).
 */
export function inspectObservedSampleTensor(
  value: unknown,
  maxDepth = MAX_TENSOR_INSPECT_DEPTH,
  maxNodes = MAX_TENSOR_INSPECT_NODES,
): ObservedSampleShape | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const firstPathDimensions: number[] = [];
  let cursor: unknown = value;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!Array.isArray(cursor)) {
      break;
    }
    firstPathDimensions.push(cursor.length);
    if (cursor.length === 0) {
      break;
    }
    cursor = cursor[0];
  }

  let visitedNodes = 0;
  let uniform = true;
  let truncatedCheck = false;

  const checkUniformity = (node: unknown, depth: number): void => {
    if (!uniform || truncatedCheck || depth >= firstPathDimensions.length) {
      return;
    }
    if (!Array.isArray(node)) {
      uniform = false;
      return;
    }
    visitedNodes += 1;
    if (visitedNodes > maxNodes) {
      truncatedCheck = true;
      return;
    }
    if (node.length !== firstPathDimensions[depth]) {
      uniform = false;
      return;
    }
    const isLeafArrayDepth = depth === firstPathDimensions.length - 1;
    for (let i = 0; i < node.length; i += 1) {
      const child = node[i];
      if (isLeafArrayDepth) {
        if (Array.isArray(child)) {
          uniform = false;
          return;
        }
      } else {
        checkUniformity(child, depth + 1);
        if (!uniform || truncatedCheck) {
          return;
        }
      }
    }
  };

  checkUniformity(value, 0);

  return {
    firstPathDimensions,
    uniform,
    truncatedCheck,
  };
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

export interface TensorContractInput {
  readonly contract: {
    readonly input_schema: Record<string, unknown>;
    readonly input_schema_version?: string | null | undefined;
    readonly limits?: Record<string, unknown> | null | undefined;
  } | null;
  readonly input_schema_version?: string | null | undefined;
  readonly request_example?: Record<string, unknown> | null | undefined;
}

/**
 * Derive a read-only tensor/array payload summary purely from the published runtime contract
 * and optional parsed request payload. Returns `null` when the contract does not use nested
 * array/tensor features (e.g. scalar MLP inputs).
 */
export function deriveTensorContractSummary(
  detail: TensorContractInput,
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

  const axisSpecs = extractNestedArrayAxes(inputSchema, featuresSchema);
  const allFixed = axisSpecs.length > 0 && axisSpecs.every((axis) => axis.kind === "fixed");
  const fixedShape = allFixed
    ? axisSpecs.map((axis) => (axis.kind === "fixed" ? axis.size : 0))
    : null;
  const elementsPerSample =
    fixedShape !== null ? fixedShape.reduce((acc, dim) => acc * dim, 1) : null;

  const payloadObj = isPlainObject(parsedPayload) ? parsedPayload : null;
  const exampleObj = isPlainObject(detail.request_example) ? detail.request_example : null;

  const instancesVal = payloadObj?.["instances"];
  const observedInstanceCount = Array.isArray(instancesVal) ? instancesVal.length : null;
  let observedFirstSample: ObservedSampleShape | null = null;
  if (Array.isArray(instancesVal) && instancesVal.length > 0 && isPlainObject(instancesVal[0])) {
    observedFirstSample = inspectObservedSampleTensor(instancesVal[0]["features"]);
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
    axisSpecs,
    fixedShape,
    elementsPerSample,
    observedInstanceCount,
    observedFirstSample,
    signalOrder,
    padOrder,
    maxBatch,
  };
}

export interface OutputClassificationContext {
  readonly outputSchemaVersion?: string | null | undefined;
  readonly inputSchemaVersion?: string | null | undefined;
  readonly outputSemantics?: Readonly<Record<string, unknown>> | null | undefined;
}

export interface EbmPredictionRow {
  readonly kind: "ebm";
  readonly index: number;
  readonly mu: number;
  readonly sigma: number;
  readonly raw_nn_score: number;
  /** Exact score_kind returned by Serving, or `null` when not reported (never fabricated). */
  readonly score_kind: string | null;
  readonly latent: readonly number[];
}

export interface MlpPredictionRow {
  readonly kind: "mlp";
  readonly index: number;
  readonly class_id: number;
  readonly label: string;
  readonly score: number;
  /** Exact score_kind returned by Serving, or `null` when not reported (never fabricated). */
  readonly score_kind: string | null;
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

function resolveContractWorkloadKind(
  context?: OutputClassificationContext | null,
): "ebm" | "mlp" | "unknown" {
  if (!context) {
    return "unknown";
  }
  const outVer = context.outputSchemaVersion ?? null;
  const inVer = context.inputSchemaVersion ?? null;
  const semScoreKind =
    typeof context.outputSemantics?.["score_kind"] === "string"
      ? context.outputSemantics["score_kind"]
      : null;

  if (
    outVer === "ebm-neural-output-v1" ||
    inVer === "ebm-spectrogram-input-v1" ||
    semScoreKind === "uncalibrated_latent_mean_plus_std"
  ) {
    return "ebm";
  }
  // Never treat generic schema version "1" alone as an MLP signal (R03); require explicit
  // documented MLP classification semantics alongside compatible schema version when present.
  if (
    semScoreKind === "uncalibrated_softmax" &&
    (outVer === null || outVer === "1") &&
    (inVer === null || inVer === "1")
  ) {
    return "mlp";
  }
  return "unknown";
}

/**
 * Inspect actual prediction output items using authoritative contract identity/semantics.
 * Never fabricates missing `score_kind` values and falls back to generic key/value rendering
 * for unrelated workloads even if they share similar field names (B1-F04 / R03).
 */
export function classifyPredictionRows(
  predictions: readonly unknown[],
  context?: OutputClassificationContext | null,
): readonly ClassifiedPredictionRow[] {
  const workloadKind = resolveContractWorkloadKind(context);

  return predictions.map((item, index): ClassifiedPredictionRow => {
    if (isPlainObject(item)) {
      const reportedScoreKind =
        typeof item["score_kind"] === "string" && item["score_kind"].trim().length > 0
          ? item["score_kind"]
          : null;

      if (
        workloadKind === "ebm" &&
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
          score_kind: reportedScoreKind,
          latent: item["latent"] as number[],
        };
      }

      if (
        workloadKind === "mlp" &&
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
          score_kind: reportedScoreKind,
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

/**
 * Safely quote a string as a POSIX shell single-quoted literal.
 * Escapes embedded single quotes using the canonical `'\''` sequence so apostrophes,
 * backticks, `$()`, and quotes cannot break shell syntax or execute commands.
 */
export function escapePosixSingleQuoted(raw: string): string {
  return `'${raw.replace(/'/g, "'\\''")}'`;
}

export interface SanitizedIntegrationSnippets {
  readonly predictPath: string;
  readonly canGenerateRunnableExample: boolean;
  readonly curlExample: string | null;
  readonly fetchExample: string | null;
  readonly requestExampleJson: string | null;
  readonly usesFilePayloadReference: boolean;
}

const INLINE_SNIPPET_CHAR_LIMIT = 2_000;
const SHELL_MULTILINE_OR_CONTROL = /[\r\n\u0000-\u001f\u007f]/;

/**
 * Generate sanitized, shell-safe placeholder-only HTTP integration examples strictly from
 * actual published `EndpointDetail.request_example`. Never fabricates runnable prediction
 * payloads for incomplete contracts and never embeds real tokens or internal URLs (B1-F03).
 */
export function buildSanitizedIntegrationSnippets(
  detail: EndpointDetail,
): SanitizedIntegrationSnippets {
  const predictPath = detail.predict_url;
  const hasCompleteExample =
    detail.contract_status === "complete" &&
    detail.contract !== null &&
    detail.request_example !== null;

  if (!hasCompleteExample) {
    return {
      predictPath,
      canGenerateRunnableExample: false,
      curlExample: null,
      fetchExample: null,
      requestExampleJson: null,
      usesFilePayloadReference: false,
    };
  }

  const requestExampleJson = JSON.stringify(detail.request_example, null, 2);
  const compactExampleJson = JSON.stringify(detail.request_example);
  const usesFilePayloadReference =
    compactExampleJson.length > INLINE_SNIPPET_CHAR_LIMIT ||
    SHELL_MULTILINE_OR_CONTROL.test(compactExampleJson);

  const curlBodyLine = usesFilePayloadReference
    ? `  --data-binary @request.json`
    : `  --data-raw ${escapePosixSingleQuoted(compactExampleJson)}`;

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
    curlBodyLine,
  ].join("\n");

  const fetchBodyExpr = usesFilePayloadReference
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
    canGenerateRunnableExample: true,
    curlExample,
    fetchExample,
    requestExampleJson,
    usesFilePayloadReference,
  };
}
