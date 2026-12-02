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

const SUPPORTED_DIALECTS = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "http://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft-07/schema#",
]);

const LOCAL_DEF_REF = /^#\/(?:\$defs|definitions)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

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

/**
 * Inspect an untrusted runtime JSON Schema before compiling it.
 * Rejects external/remote `$ref`, unknown dialects, `$dynamicRef`/`$recursiveRef`,
 * remote `$id` URIs, oversized payloads, excessive node counts, and deep nesting.
 */
export function assertSafeRuntimeSchema(schema: unknown): Record<string, unknown> {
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

  const visit = (node: unknown, depth: number): void => {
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

    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
      }
      return;
    }

    if (!isPlainObject(node)) {
      return;
    }

    if ("$dynamicRef" in node || "$recursiveRef" in node) {
      throw new SchemaSecurityError(
        "UNSUPPORTED_DYNAMIC_REF",
        "Dynamic or recursive JSON Schema references are not permitted",
      );
    }

    if (typeof node["$id"] === "string" && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(node["$id"])) {
      throw new SchemaSecurityError(
        "REMOTE_SCHEMA_ID_FORBIDDEN",
        "Remote URI $id declarations are not permitted in runtime schemas",
      );
    }

    if ("$ref" in node) {
      const ref = node["$ref"];
      if (typeof ref !== "string" || !LOCAL_DEF_REF.test(ref)) {
        throw new SchemaSecurityError(
          "UNSAFE_SCHEMA_REF",
          "Only local #/$defs/... or #/definitions/... references are permitted",
        );
      }
    }

    for (const value of Object.values(node)) {
      if (typeof value === "object" && value !== null) {
        visit(value, depth + 1);
      }
    }
  };

  visit(schema, 0);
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
      strict: false,
      allErrors: true,
      coerceTypes: false,
      useDefaults: false,
      removeAdditional: false,
      validateFormats: false,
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

function formatAjvErrors(errors: readonly ErrorObject[] | null | undefined): string[] {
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
  const cloned = JSON.parse(JSON.stringify(requestExample)) as unknown;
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
 * changing array ordering, or silently coercing invalid numbers into null.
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
  const clone = JSON.parse(JSON.stringify(draft.parsedValue)) as Record<string, unknown>;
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
  const clone = JSON.parse(JSON.stringify(draft.parsedValue)) as Record<string, unknown>;
  if (!Array.isArray(clone["instances"])) {
    return draft;
  }
  clone["instances"].push(JSON.parse(JSON.stringify(templateInstance)));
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
  const clone = JSON.parse(JSON.stringify(draft.parsedValue)) as Record<string, unknown>;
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

/**
 * Validate the shared draft against the compiled runtime schema, verify endpoint identity,
 * and measure exact UTF-8 byte length of the serialized body to be transmitted.
 */
export function evaluatePredictionDraft(
  draft: SharedPredictionDraft,
  prepared: PreparedPredictionContract,
): EvaluatedPredictionDraft {
  if (draft.parseError !== null) {
    return {
      validJson: false,
      schemaValid: false,
      validationErrors: [`JSON syntax error: ${draft.parseError}`],
      serializedBody: null,
      byteLength: measureUtf8Bytes(draft.rawText),
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit: measureUtf8Bytes(draft.rawText) > prepared.maxBodyBytes,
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

  const schemaValid = Boolean(prepared.validate(draft.parsedValue));
  const validationErrors = schemaValid ? [] : formatAjvErrors(prepared.validate.errors);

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

  if (exceedsByteLimit) {
    validationErrors.push(
      `Serialized UTF-8 payload (${byteLength} bytes) exceeds limit (${prepared.maxBodyBytes} bytes).`,
    );
  }

  return {
    validJson: true,
    schemaValid,
    validationErrors,
    serializedBody,
    byteLength,
    maxBodyBytes: prepared.maxBodyBytes,
    exceedsByteLimit,
    endpointIdentityMismatch,
    canSubmit: schemaValid && !exceedsByteLimit && !endpointIdentityMismatch,
  };
}
