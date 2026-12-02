/**
 * Runtime JSON Schema security validation, Ajv Draft 2020-12 compilation, minimal
 * schema-driven basic form analysis, and shared lossless request draft model (FE03-T05 / T06).
 *
 * CSP note for future production deployment:
 * Ajv compiles JSON Schemas via dynamic `Function` generation at runtime. Do not weaken
 * production Content-Security-Policy with `unsafe-eval` without explicit security review;
 * evaluate precompiled validators or zero-eval interpreters before M4 production hardening.
 */

import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020";

import type { EndpointDetail } from "../../api/prediction/client";

export const GATEWAY_MAX_BODY_BYTES = 8_388_608; // 8 MiB
export const MAX_SCHEMA_BYTES = 262_144; // 256 KiB
export const MAX_SCHEMA_NODES = 2_000;
export const MAX_SCHEMA_DEPTH = 24;
export const MAX_REF_DEPTH = 16;
export const MAX_REF_EXPANSIONS = 2_000;
export const MAX_SCHEMA_PATTERN_LENGTH = 128;

const SUPPORTED_DIALECTS = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "http://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft-07/schema#",
]);

// Narrow supported keyword subset aligned to actual emitted MLP and EBM schemas.
// Intentionally excludes O(n^2) array uniqueness (`uniqueItems`), `format`, and
// backtracking combinators (`anyOf`/`oneOf`/`allOf`/`not`) that are unused by current models.
const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  // Core & references
  "$schema",
  "$defs",
  "definitions",
  "$ref",
  "$id",
  "$comment",
  // Annotations
  "title",
  "description",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  // Type & value assertions
  "type",
  "enum",
  "const",
  // Object constraints
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  // Array constraints
  "items",
  "minItems",
  "maxItems",
  // Numeric constraints
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  // String constraints
  "minLength",
  "maxLength",
  "pattern",
]);

const SCHEMA_MAP_KEYWORDS = new Set(["properties", "$defs", "definitions"]);
const SCHEMA_CHILD_KEYWORDS = new Set(["items", "additionalProperties"]);
const DATA_VALUE_KEYWORDS = new Set(["default", "examples", "enum", "const", "required"]);

const LOCAL_DEF_REF = /^#\/(?:\$defs|definitions)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
// Exact allowlist of reviewed patterns emitted by actual backend MLP and EBM request DTOs
// (`src/api/ml_schemas.py::PredictionRequest`, `src/api/ebm_schemas.py::EBMPredictionRequest`).
const REVIEWED_SCHEMA_PATTERNS: ReadonlySet<string> = new Set([
  "^[a-z][a-z0-9-]{0,63}$",
]);

export class SchemaSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SchemaSecurityError";
    this.code = code;
  }
}

export type ScalarFieldType = "number" | "integer" | "string" | "boolean";

export interface BasicFormScalarField {
  readonly name: string;
  readonly path: readonly string[];
  readonly label: string;
  readonly description: string | null;
  readonly type: ScalarFieldType;
  readonly required: boolean;
  readonly minimum: number | null;
  readonly maximum: number | null;
  readonly enumValues: readonly (string | number | boolean)[] | null;
  readonly constValue: string | number | boolean | null;
}

export interface BasicFormSpec {
  readonly supported: true;
  readonly endpointIdReadOnly: boolean;
  readonly schemaVersionConst: string | null;
  readonly instancesProperty: string;
  readonly minItems: number;
  readonly maxItems: number;
  readonly instanceWrapperKey: string | null;
  readonly itemFields: readonly BasicFormScalarField[];
}

export interface UnsupportedFormSpec {
  readonly supported: false;
  readonly reason: string;
}

export type BasicFormAnalysis = BasicFormSpec | UnsupportedFormSpec;

export interface CompiledPredictionContract {
  readonly supported: true;
  readonly validate: ValidateFunction;
  readonly form: BasicFormAnalysis;
  readonly maxBodyBytes: number;
  readonly expectedEndpointId: string;
  readonly expectedSchemaVersion: string | null;
}

export interface UnsupportedPredictionContract {
  readonly supported: false;
  readonly reason: string;
  readonly code: string;
  readonly maxBodyBytes: number;
}

export type PreparedPredictionContract =
  | CompiledPredictionContract
  | UnsupportedPredictionContract;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Measure exact UTF-8 serialized byte length (never JavaScript UTF-16 `.length`). */
export function measureUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function lookupLocalRefTarget(
  root: Record<string, unknown>,
  ref: string,
): Record<string, unknown> {
  if (!LOCAL_DEF_REF.test(ref)) {
    throw new SchemaSecurityError(
      "UNSAFE_SCHEMA_REF",
      "Only local #/$defs/... or #/definitions/... references are permitted",
    );
  }
  const segments = ref.slice(2).split("/");
  let current: unknown = root;
  for (const segment of segments) {
    if (!isPlainObject(current) || !(segment in current)) {
      throw new SchemaSecurityError("UNRESOLVED_SCHEMA_REF", `Unresolved local reference '${ref}'`);
    }
    current = current[segment];
  }
  if (!isPlainObject(current)) {
    throw new SchemaSecurityError(
      "INVALID_SCHEMA_REF",
      `Reference '${ref}' does not target a schema object`,
    );
  }
  return current;
}

export interface RuntimeSchemaSecurityOptions {
  /** Explicit allowlist of reviewed regular expression patterns permitted for this schema domain. */
  readonly allowedPatterns?: ReadonlySet<string> | undefined;
}

/**
 * Inspect an untrusted runtime JSON Schema before compiling it.
 * Rejects external/remote `$ref`, unknown dialects, `$dynamicRef`/`$recursiveRef`,
 * remote `$id` URIs, unsupported validation keywords (including `format`),
 * circular/unresolved/pathological `$ref` graphs across the entire schema,
 * oversized payloads, excessive node counts, and deep nesting.
 */
export function assertSafeRuntimeSchema(
  schema: unknown,
  options?: RuntimeSchemaSecurityOptions,
): Record<string, unknown> {
  const allowedPatterns = options?.allowedPatterns ?? REVIEWED_SCHEMA_PATTERNS;
  if (!isPlainObject(schema)) {
    throw new SchemaSecurityError("INVALID_SCHEMA", "Input schema must be a JSON object");
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    throw new SchemaSecurityError("INVALID_SCHEMA", "Input schema could not be serialized");
  }
  if (measureUtf8Bytes(serialized) > MAX_SCHEMA_BYTES) {
    throw new SchemaSecurityError(
      "SCHEMA_TOO_LARGE",
      `Input schema exceeds maximum allowed size (${MAX_SCHEMA_BYTES} bytes)`,
    );
  }

  const dialect = schema["$schema"];
  if (dialect !== undefined) {
    if (typeof dialect !== "string" || !SUPPORTED_DIALECTS.has(dialect)) {
      throw new SchemaSecurityError(
        "UNSUPPORTED_DIALECT",
        "Input schema uses an unsupported JSON Schema dialect",
      );
    }
  }

  let nodeCount = 0;

  const bumpNodeCount = (depth: number): void => {
    if (depth > MAX_SCHEMA_DEPTH) {
      throw new SchemaSecurityError(
        "SCHEMA_TOO_DEEP",
        `Input schema exceeds maximum nesting depth (${MAX_SCHEMA_DEPTH})`,
      );
    }
    nodeCount += 1;
    if (nodeCount > MAX_SCHEMA_NODES) {
      throw new SchemaSecurityError(
        "SCHEMA_TOO_COMPLEX",
        `Input schema exceeds maximum node count (${MAX_SCHEMA_NODES})`,
      );
    }
  };

  const visitDataValue = (value: unknown, depth: number): void => {
    bumpNodeCount(depth);
    if (Array.isArray(value)) {
      for (const item of value) {
        visitDataValue(item, depth + 1);
      }
      return;
    }
    if (isPlainObject(value)) {
      for (const child of Object.values(value)) {
        if (typeof child === "object" && child !== null) {
          visitDataValue(child, depth + 1);
        }
      }
    }
  };

  const visitSchemaNode = (node: unknown, depth: number): void => {
    bumpNodeCount(depth);
    if (typeof node === "boolean") {
      return;
    }
    if (!isPlainObject(node)) {
      throw new SchemaSecurityError("INVALID_SCHEMA", "Schema node must be an object or boolean");
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "$dynamicRef" || key === "$recursiveRef") {
        throw new SchemaSecurityError(
          "UNSUPPORTED_DYNAMIC_REF",
          "Dynamic or recursive JSON Schema references are not permitted",
        );
      }
      if (key === "format") {
        throw new SchemaSecurityError(
          "UNSUPPORTED_FORMAT_KEYWORD",
          "JSON Schema 'format' keyword is not enforced by this runtime validator",
        );
      }
      if (!SUPPORTED_SCHEMA_KEYWORDS.has(key)) {
        throw new SchemaSecurityError(
          "UNSUPPORTED_SCHEMA_KEYWORD",
          `Unsupported JSON Schema keyword '${key}' cannot be safely enforced`,
        );
      }
      if (key === "$id" && typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
        throw new SchemaSecurityError(
          "REMOTE_SCHEMA_ID_FORBIDDEN",
          "Remote URI $id declarations are not permitted in runtime schemas",
        );
      }
      if (key === "$ref") {
        if (typeof value !== "string" || !LOCAL_DEF_REF.test(value)) {
          throw new SchemaSecurityError(
            "UNSAFE_SCHEMA_REF",
            "Only local #/$defs/... or #/definitions/... references are permitted",
          );
        }
        continue;
      }
      if (key === "pattern") {
        if (
          typeof value !== "string" ||
          value.length > MAX_SCHEMA_PATTERN_LENGTH ||
          !allowedPatterns.has(value)
        ) {
          throw new SchemaSecurityError(
            "UNSAFE_SCHEMA_PATTERN",
            "Only explicitly reviewed regular expression patterns are permitted in runtime schemas",
          );
        }
        continue;
      }

      if (SCHEMA_MAP_KEYWORDS.has(key)) {
        if (!isPlainObject(value)) {
          throw new SchemaSecurityError(
            "INVALID_SCHEMA",
            `Keyword '${key}' must map names to schema objects`,
          );
        }
        bumpNodeCount(depth + 1);
        for (const subSchema of Object.values(value)) {
          visitSchemaNode(subSchema, depth + 2);
        }
        continue;
      }

      if (SCHEMA_CHILD_KEYWORDS.has(key)) {
        visitSchemaNode(value, depth + 1);
        continue;
      }

      if (DATA_VALUE_KEYWORDS.has(key) && typeof value === "object" && value !== null) {
        visitDataValue(value, depth + 1);
        continue;
      }

      if (typeof value === "object" && value !== null) {
        visitDataValue(value, depth + 1);
      }
    }
  };

  visitSchemaNode(schema, 0);

  // Validate the entire local $ref graph across all schema nodes for unresolved targets,
  // direct/indirect cycles, excessive ref depth, and exponential diamond expansion.
  let refExpansions = 0;

  const validateRefGraph = (
    node: unknown,
    activeRefs: ReadonlySet<string>,
    refDepth: number,
  ): void => {
    if (!isPlainObject(node)) {
      return;
    }

    if (typeof node["$ref"] === "string") {
      const ref = node["$ref"];
      if (activeRefs.has(ref)) {
        throw new SchemaSecurityError(
          "CIRCULAR_SCHEMA_REF",
          `Circular $ref detected in input schema ('${ref}')`,
        );
      }
      if (refDepth + 1 > MAX_REF_DEPTH) {
        throw new SchemaSecurityError(
          "REF_DEPTH_EXCEEDED",
          "JSON Schema $ref nesting exceeded limit",
        );
      }
      refExpansions += 1;
      if (refExpansions > MAX_REF_EXPANSIONS) {
        throw new SchemaSecurityError(
          "REF_EXPANSION_EXCEEDED",
          `JSON Schema $ref expansion exceeded safety limit (${MAX_REF_EXPANSIONS})`,
        );
      }
      const target = lookupLocalRefTarget(schema, ref);
      const nextActive = new Set(activeRefs);
      nextActive.add(ref);
      validateRefGraph(target, nextActive, refDepth + 1);
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "$defs" || key === "definitions") {
        // Definitions are checked directly from root below so root-level cycles inside
        // unreferenced definitions are still caught without re-expanding on every hop.
        continue;
      }
      if (key === "properties" && isPlainObject(value)) {
        for (const propSchema of Object.values(value)) {
          validateRefGraph(propSchema, activeRefs, refDepth);
        }
      } else if (SCHEMA_CHILD_KEYWORDS.has(key)) {
        validateRefGraph(value, activeRefs, refDepth);
      }
    }
  };

  validateRefGraph(schema, new Set(), 0);
  for (const defsKey of ["$defs", "definitions"] as const) {
    const defsObj = schema[defsKey];
    if (isPlainObject(defsObj)) {
      for (const [defName, defSchema] of Object.entries(defsObj)) {
        validateRefGraph(defSchema, new Set([`#/${defsKey}/${defName}`]), 0);
      }
    }
  }

  return schema;
}

/** Resolve a local `#/$defs/...` or `#/definitions/...` pointer with cycle & depth protection. */
export function resolveLocalSchemaRef(
  root: Record<string, unknown>,
  node: Record<string, unknown>,
  seen: ReadonlySet<string> = new Set(),
  depth = 0,
): Record<string, unknown> {
  if (depth > MAX_REF_DEPTH) {
    throw new SchemaSecurityError("REF_DEPTH_EXCEEDED", "JSON Schema $ref nesting exceeded limit");
  }
  const ref = node["$ref"];
  if (typeof ref !== "string") {
    return node;
  }
  if (!LOCAL_DEF_REF.test(ref)) {
    throw new SchemaSecurityError("UNSAFE_SCHEMA_REF", "Only local schema references are permitted");
  }
  if (seen.has(ref)) {
    throw new SchemaSecurityError("CIRCULAR_SCHEMA_REF", "Circular $ref detected in input schema");
  }

  const segments = ref.slice(2).split("/");
  let current: unknown = root;
  for (const segment of segments) {
    if (!isPlainObject(current) || !(segment in current)) {
      throw new SchemaSecurityError("UNRESOLVED_SCHEMA_REF", `Unresolved local reference '${ref}'`);
    }
    current = current[segment];
  }
  if (!isPlainObject(current)) {
    throw new SchemaSecurityError("INVALID_SCHEMA_REF", `Reference '${ref}' does not target a schema object`);
  }

  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  const resolvedTarget = resolveLocalSchemaRef(root, current, nextSeen, depth + 1);
  // Preserve sibling annotations (like description) without mutating source schemas.
  return {
    ...resolvedTarget,
    ...(typeof node["description"] === "string" ? { description: node["description"] } : {}),
    ...(typeof node["title"] === "string" ? { title: node["title"] } : {}),
  };
}

function parseScalarField(
  root: Record<string, unknown>,
  name: string,
  path: readonly string[],
  rawSchema: unknown,
  required: boolean,
): BasicFormScalarField | null {
  if (!isPlainObject(rawSchema)) {
    return null;
  }
  const schema = resolveLocalSchemaRef(root, rawSchema);
  if ("anyOf" in schema || "oneOf" in schema || "allOf" in schema) {
    return null;
  }

  const rawType = schema["type"];
  if (
    rawType !== "number" &&
    rawType !== "integer" &&
    rawType !== "string" &&
    rawType !== "boolean"
  ) {
    return null;
  }

  const enumRaw = schema["enum"];
  let enumValues: readonly (string | number | boolean)[] | null = null;
  if (Array.isArray(enumRaw)) {
    if (!enumRaw.every((v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
      return null;
    }
    enumValues = enumRaw;
  }

  const constRaw = schema["const"];
  const constValue =
    typeof constRaw === "string" || typeof constRaw === "number" || typeof constRaw === "boolean"
      ? constRaw
      : null;

  return {
    name,
    path,
    label: typeof schema["title"] === "string" ? schema["title"] : name,
    description: typeof schema["description"] === "string" ? schema["description"] : null,
    type: rawType,
    required,
    minimum: typeof schema["minimum"] === "number" ? schema["minimum"] : null,
    maximum: typeof schema["maximum"] === "number" ? schema["maximum"] : null,
    enumValues,
    constValue,
  };
}

/**
 * Determine whether a validated runtime JSON Schema fits the minimal FE-PR03 basic
 * structured form subset (e.g. MLP PredictionRequest with scalar feature properties).
 * Complex schemas (such as EBM's 4D spectrogram tensor `[7,4,9,31]`) return `supported: false`
 * so the UI preserves the payload and routes the user to the validated raw JSON editor.
 */
export function analyzeBasicFormSchema(rawRoot: Record<string, unknown>): BasicFormAnalysis {
  const root = resolveLocalSchemaRef(rawRoot, rawRoot);
  if (root["type"] !== "object" || !isPlainObject(root["properties"])) {
    return { supported: false, reason: "Root schema is not a fixed-property object." };
  }

  const rootProps = root["properties"];
  const allowedMetaKeys = new Set(["endpoint_id", "schema_version", "instances"]);
  for (const key of Object.keys(rootProps)) {
    if (!allowedMetaKeys.has(key)) {
      return {
        supported: false,
        reason: `Additional structured top-level field '${key}' requires the raw JSON editor.`,
      };
    }
  }

  const instancesRaw = rootProps["instances"];
  if (!isPlainObject(instancesRaw)) {
    return { supported: false, reason: "Schema does not define an 'instances' array." };
  }
  const instancesSchema = resolveLocalSchemaRef(rawRoot, instancesRaw);
  if (instancesSchema["type"] !== "array" || !isPlainObject(instancesSchema["items"])) {
    return { supported: false, reason: "'instances' schema is not a typed array." };
  }

  const itemSchema = resolveLocalSchemaRef(rawRoot, instancesSchema["items"]);
  if (itemSchema["type"] !== "object" || !isPlainObject(itemSchema["properties"])) {
    return { supported: false, reason: "Instance item schema is not an object with fixed properties." };
  }

  const itemProps = itemSchema["properties"];
  const itemKeys = Object.keys(itemProps);
  const itemRequired = new Set(
    Array.isArray(itemSchema["required"])
      ? itemSchema["required"].filter((v): v is string => typeof v === "string")
      : [],
  );

  let instanceWrapperKey: string | null = null;
  let targetProps: Record<string, unknown> = itemProps;
  let targetRequired = itemRequired;

  // Support standard `{ features: { sensor_a, sensor_b } }` instance wrapper cleanly.
  if (itemKeys.length === 1 && itemKeys[0] === "features" && isPlainObject(itemProps["features"])) {
    const featuresSchema = resolveLocalSchemaRef(rawRoot, itemProps["features"]);
    if (featuresSchema["type"] === "array") {
      return {
        supported: false,
        reason: "Nested array/tensor feature payloads require the lossless raw JSON editor.",
      };
    }
    if (featuresSchema["type"] !== "object" || !isPlainObject(featuresSchema["properties"])) {
      return {
        supported: false,
        reason: "Feature schema structure is not supported by the basic structured form.",
      };
    }
    instanceWrapperKey = "features";
    targetProps = featuresSchema["properties"];
    targetRequired = new Set(
      Array.isArray(featuresSchema["required"])
        ? featuresSchema["required"].filter((v): v is string => typeof v === "string")
        : [],
    );
  }

  const fields: BasicFormScalarField[] = [];
  for (const [fieldName, fieldSchema] of Object.entries(targetProps)) {
    const parsed = parseScalarField(
      rawRoot,
      fieldName,
      instanceWrapperKey ? [instanceWrapperKey, fieldName] : [fieldName],
      fieldSchema,
      targetRequired.has(fieldName),
    );
    if (!parsed) {
      return {
        supported: false,
        reason: `Field '${fieldName}' uses nested or complex schema types; use the raw JSON editor.`,
      };
    }
    fields.push(parsed);
  }

  if (fields.length === 0) {
    return { supported: false, reason: "Schema defines no editable scalar fields." };
  }

  const schemaVersionRaw = rootProps["schema_version"];
  let schemaVersionConst: string | null = null;
  if (isPlainObject(schemaVersionRaw)) {
    const resolvedSv = resolveLocalSchemaRef(rawRoot, schemaVersionRaw);
    if (typeof resolvedSv["const"] === "string") {
      schemaVersionConst = resolvedSv["const"];
    }
  }

  return {
    supported: true,
    endpointIdReadOnly: true,
    schemaVersionConst,
    instancesProperty: "instances",
    minItems: typeof instancesSchema["minItems"] === "number" ? instancesSchema["minItems"] : 1,
    maxItems: typeof instancesSchema["maxItems"] === "number" ? instancesSchema["maxItems"] : 128,
    instanceWrapperKey,
    itemFields: fields,
  };
}

/** Bounded per-session validator cache (max 16 compiled contracts). */
export class PredictionSchemaCache {
  readonly #cache = new Map<string, PreparedPredictionContract>();
  readonly #maxEntries: number;

  constructor(maxEntries = 16) {
    this.#maxEntries = maxEntries;
  }

  getOrPrepare(detail: EndpointDetail): PreparedPredictionContract {
    const contractLimits = detail.contract?.limits;
    const contractMax =
      contractLimits && typeof contractLimits["max_body_bytes"] === "number"
        ? contractLimits["max_body_bytes"]
        : GATEWAY_MAX_BODY_BYTES;
    const maxBodyBytes = Math.min(contractMax, GATEWAY_MAX_BODY_BYTES);

    if (
      detail.contract_status !== "complete" ||
      !detail.contract ||
      !detail.request_example
    ) {
      return {
        supported: false,
        code: "INCOMPLETE_CONTRACT",
        reason:
          "Endpoint contract is incomplete; automatic schema-driven prediction editing is disabled.",
        maxBodyBytes,
      };
    }

    const cacheKey = `${detail.endpoint_id}:${detail.contract_digest ?? "none"}:${detail.generation}`;
    const existing = this.#cache.get(cacheKey);
    if (existing) {
      return existing;
    }

    const prepared = preparePredictionContract(
      detail.contract.input_schema,
      detail.endpoint_id,
      detail.contract.input_schema_version,
      maxBodyBytes,
    );

    if (this.#cache.size >= this.#maxEntries) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.#cache.delete(oldestKey);
      }
    }
    this.#cache.set(cacheKey, prepared);
    return prepared;
  }

  clear(): void {
    this.#cache.clear();
  }
}

export function preparePredictionContract(
  inputSchema: unknown,
  expectedEndpointId: string,
  expectedSchemaVersion: string | null,
  maxBodyBytes: number = GATEWAY_MAX_BODY_BYTES,
): PreparedPredictionContract {
  const safeLimit = Math.min(maxBodyBytes, GATEWAY_MAX_BODY_BYTES);
  let safeSchema: Record<string, unknown>;
  try {
    safeSchema = assertSafeRuntimeSchema(inputSchema);
  } catch (error) {
    if (error instanceof SchemaSecurityError) {
      return {
        supported: false,
        code: error.code,
        reason: error.message,
        maxBodyBytes: safeLimit,
      };
    }
    return {
      supported: false,
      code: "INVALID_SCHEMA",
      reason: "Runtime input schema failed safety validation.",
      maxBodyBytes: safeLimit,
    };
  }

  // Deep clone schema so Ajv never mutates caller-owned discovery payloads.
  const clonedSchema = JSON.parse(JSON.stringify(safeSchema)) as Record<string, unknown>;

  let validate: ValidateFunction;
  try {
    const ajv = new Ajv2020({
      strict: true,
      allowUnionTypes: true,
      allErrors: true,
      coerceTypes: false,
      useDefaults: false,
      removeAdditional: false,
      validateFormats: true,
    });
    validate = ajv.compile(clonedSchema);
  } catch {
    return {
      supported: false,
      code: "SCHEMA_COMPILE_FAILED",
      reason: "Runtime JSON Schema validator could not compile this contract.",
      maxBodyBytes: safeLimit,
    };
  }

  let form: BasicFormAnalysis;
  try {
    form = analyzeBasicFormSchema(safeSchema);
  } catch (error) {
    return {
      supported: false,
      code: error instanceof SchemaSecurityError ? error.code : "SCHEMA_ANALYSIS_FAILED",
      reason:
        error instanceof Error
          ? error.message
          : "Runtime JSON Schema could not be analyzed safely.",
      maxBodyBytes: safeLimit,
    };
  }

  return {
    supported: true,
    validate,
    form,
    maxBodyBytes: safeLimit,
    expectedEndpointId,
    expectedSchemaVersion,
  };
}

export function formatAjvErrors(errors: readonly ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) {
    return [];
  }
  return errors.slice(0, 20).map((err) => {
    const location = err.instancePath || "/";
    const detail = err.message ?? "failed validation";
    return `${location}: ${detail}`;
  });
}

export interface SharedPredictionDraft {
  readonly rawText: string;
  readonly parsedValue: unknown;
  readonly parseError: string | null;
}

export interface EvaluatedPredictionDraft {
  readonly validJson: boolean;
  readonly schemaValid: boolean;
  readonly validationErrors: readonly string[];
  readonly serializedBody: string | null;
  readonly byteLength: number;
  readonly maxBodyBytes: number;
  readonly exceedsByteLimit: boolean;
  readonly endpointIdentityMismatch: boolean;
  readonly canSubmit: boolean;
}

export function createPredictionDraftFromExample(
  requestExample: Record<string, unknown>,
): SharedPredictionDraft {
  if (hasNonFiniteNumber(requestExample)) {
    return {
      rawText: "",
      parsedValue: null,
      parseError: "Request example contains non-finite numeric values (NaN or Infinity).",
    };
  }
  const cloned = structuredClone(requestExample) as unknown;
  return {
    rawText: JSON.stringify(cloned, null, 2),
    parsedValue: cloned,
    parseError: null,
  };
}

export function updateDraftFromRawText(rawText: string): SharedPredictionDraft {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    return {
      rawText,
      parsedValue: parsed,
      parseError: null,
    };
  } catch (error) {
    return {
      rawText,
      parsedValue: null,
      parseError: error instanceof Error ? error.message : "Invalid JSON syntax",
    };
  }
}

/**
 * Update a single scalar field inside an instance without dropping unknown fields,
 * changing array ordering, or silently converting non-finite numeric values to null.
 */
export function updateDraftInstanceField(
  draft: SharedPredictionDraft,
  instanceIndex: number,
  wrapperKey: string | null,
  fieldName: string,
  nextValue: string | number | boolean,
): SharedPredictionDraft {
  if (draft.parseError !== null || !isPlainObject(draft.parsedValue)) {
    return draft;
  }
  if (typeof nextValue === "number" && !Number.isFinite(nextValue)) {
    return {
      rawText: draft.rawText,
      parsedValue: null,
      parseError: "Non-finite numeric value (NaN or Infinity) is not permitted in JSON payloads.",
    };
  }
  if (hasNonFiniteNumber(draft.parsedValue)) {
    return {
      rawText: draft.rawText,
      parsedValue: null,
      parseError: "Draft contains non-finite numeric values (NaN or Infinity).",
    };
  }
  const clone = structuredClone(draft.parsedValue) as Record<string, unknown>;
  const instances = clone["instances"];
  if (!Array.isArray(instances) || !isPlainObject(instances[instanceIndex])) {
    return draft;
  }
  const instance = instances[instanceIndex] as Record<string, unknown>;
  if (wrapperKey !== null) {
    if (!isPlainObject(instance[wrapperKey])) {
      instance[wrapperKey] = {};
    }
    (instance[wrapperKey] as Record<string, unknown>)[fieldName] = nextValue;
  } else {
    instance[fieldName] = nextValue;
  }
  return {
    rawText: JSON.stringify(clone, null, 2),
    parsedValue: clone,
    parseError: null,
  };
}

export function appendDraftInstance(
  draft: SharedPredictionDraft,
  templateInstance: unknown,
): SharedPredictionDraft {
  if (draft.parseError !== null || !isPlainObject(draft.parsedValue)) {
    return draft;
  }
  if (hasNonFiniteNumber(draft.parsedValue) || hasNonFiniteNumber(templateInstance)) {
    return {
      rawText: draft.rawText,
      parsedValue: null,
      parseError: "Cannot append instance containing non-finite numeric values (NaN or Infinity).",
    };
  }
  const clone = structuredClone(draft.parsedValue) as Record<string, unknown>;
  if (!Array.isArray(clone["instances"])) {
    return draft;
  }
  clone["instances"].push(structuredClone(templateInstance));
  return {
    rawText: JSON.stringify(clone, null, 2),
    parsedValue: clone,
    parseError: null,
  };
}

export function removeDraftInstance(
  draft: SharedPredictionDraft,
  instanceIndex: number,
): SharedPredictionDraft {
  if (draft.parseError !== null || !isPlainObject(draft.parsedValue)) {
    return draft;
  }
  if (hasNonFiniteNumber(draft.parsedValue)) {
    return {
      rawText: draft.rawText,
      parsedValue: null,
      parseError: "Draft contains non-finite numeric values (NaN or Infinity).",
    };
  }
  const clone = structuredClone(draft.parsedValue) as Record<string, unknown>;
  if (!Array.isArray(clone["instances"]) || clone["instances"].length <= 1) {
    return draft;
  }
  clone["instances"].splice(instanceIndex, 1);
  return {
    rawText: JSON.stringify(clone, null, 2),
    parsedValue: clone,
    parseError: null,
  };
}

export function hasNonFiniteNumber(value: unknown, depth = 0): boolean {
  if (depth > 64) {
    return true;
  }
  if (typeof value === "number") {
    return !Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasNonFiniteNumber(item, depth + 1));
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((child) => hasNonFiniteNumber(child, depth + 1));
  }
  return false;
}

/**
 * Resolve an enum option by its index while preserving original scalar type
 * (number, boolean, or string) rather than coercing to string.
 */
export function selectEnumOptionByIndex(
  enumValues: readonly (string | number | boolean)[],
  rawIndex: string,
): string | number | boolean | undefined {
  if (!/^\d+$/.test(rawIndex)) {
    return undefined;
  }
  const index = Number(rawIndex);
  if (!Number.isInteger(index) || index < 0 || index >= enumValues.length) {
    return undefined;
  }
  return enumValues[index];
}

/**
 * Validate the shared draft against the compiled runtime schema, verify endpoint identity,
 * and measure exact UTF-8 byte length of the serialized body to be transmitted.
 * Enforces byte limits and finite-number checks BEFORE invoking the compiled validator.
 */
export function evaluatePredictionDraft(
  draft: SharedPredictionDraft,
  prepared: PreparedPredictionContract,
): EvaluatedPredictionDraft {
  if (draft.parseError !== null) {
    const rawBytes = measureUtf8Bytes(draft.rawText);
    return {
      validJson: false,
      schemaValid: false,
      validationErrors: [`JSON syntax error: ${draft.parseError}`],
      serializedBody: null,
      byteLength: rawBytes,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit: rawBytes > prepared.maxBodyBytes,
      endpointIdentityMismatch: false,
      canSubmit: false,
    };
  }

  if (hasNonFiniteNumber(draft.parsedValue)) {
    const rawBytes = measureUtf8Bytes(draft.rawText);
    return {
      validJson: false,
      schemaValid: false,
      validationErrors: ["Payload contains non-finite numeric values (NaN or Infinity)."],
      serializedBody: null,
      byteLength: rawBytes,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit: rawBytes > prepared.maxBodyBytes,
      endpointIdentityMismatch: false,
      canSubmit: false,
    };
  }

  const serializedBody = JSON.stringify(draft.parsedValue);
  const byteLength = measureUtf8Bytes(serializedBody);
  const exceedsByteLimit = byteLength > prepared.maxBodyBytes;

  if (!prepared.supported) {
    return {
      validJson: true,
      schemaValid: false,
      validationErrors: [prepared.reason],
      serializedBody,
      byteLength,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit,
      endpointIdentityMismatch: false,
      canSubmit: false,
    };
  }

  // Enforce payload size limit BEFORE running runtime schema validation (F05-B).
  if (exceedsByteLimit) {
    return {
      validJson: true,
      schemaValid: false,
      validationErrors: [
        `Serialized UTF-8 payload (${byteLength} bytes) exceeds limit (${prepared.maxBodyBytes} bytes). Reduce payload size before schema validation and submission.`,
      ],
      serializedBody,
      byteLength,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit: true,
      endpointIdentityMismatch: false,
      canSubmit: false,
    };
  }

  let schemaValid = false;
  let validationErrors: string[] = [];
  try {
    schemaValid = Boolean(prepared.validate(draft.parsedValue));
    validationErrors = schemaValid ? [] : formatAjvErrors(prepared.validate.errors);
  } catch {
    schemaValid = false;
    validationErrors = ["Runtime JSON Schema validation failed unexpectedly; submission blocked."];
  }

  let endpointIdentityMismatch = false;
  if (isPlainObject(draft.parsedValue)) {
    if (draft.parsedValue["endpoint_id"] !== prepared.expectedEndpointId) {
      endpointIdentityMismatch = true;
      validationErrors.push(
        `Request endpoint_id must match selected endpoint '${prepared.expectedEndpointId}'.`,
      );
    }
    if (
      prepared.expectedSchemaVersion !== null &&
      "schema_version" in draft.parsedValue &&
      draft.parsedValue["schema_version"] !== prepared.expectedSchemaVersion
    ) {
      endpointIdentityMismatch = true;
      validationErrors.push(
        `Request schema_version must match contract version '${prepared.expectedSchemaVersion}'.`,
      );
    }
  } else {
    endpointIdentityMismatch = true;
  }

  return {
    validJson: true,
    schemaValid,
    validationErrors,
    serializedBody,
    byteLength,
    maxBodyBytes: prepared.maxBodyBytes,
    exceedsByteLimit: false,
    endpointIdentityMismatch,
    canSubmit: schemaValid && !endpointIdentityMismatch,
  };
}
