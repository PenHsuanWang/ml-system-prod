/**
 * Reusable runtime JSON Schema validation, structured form analysis, and lossless
 * draft evaluation for Management configuration consumers (FE05-T03):
 * - Dataset Builder `request_schema` (`POST /api/v1/datasets/build-jobs`, envelope = `"direct"`).
 * - Training Recipe `spec_schema` (`POST /api/v1/training/jobs`, envelope = `"wrapped_spec"`).
 *
 * Reuses `assertSafeRuntimeSchema`, `resolveLocalSchemaRef`, `measureUtf8Bytes`,
 * `hasNonFiniteNumber`, and `formatAjvErrors` from `predictionSchema.ts` without weakening
 * existing Prediction Contract security boundaries.
 */

import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";

import {
  assertSafeRuntimeSchema,
  formatAjvErrors,
  hasNonFiniteNumber,
  measureUtf8Bytes,
  resolveLocalSchemaRef,
  SchemaSecurityError,
  type ScalarFieldType,
} from "./predictionSchema";

/** Default safe body limit for Management configuration submissions (64 KiB). */
export const DEFAULT_CONFIG_MAX_BODY_BYTES = 65_536;

/**
 * Exact allowlist of reviewed linear regular expression patterns emitted by actual backend
 * Dataset Builder (`src/api/datasets/build_jobs.py`) and Endpoint DTOs:
 * - `^[A-Za-z0-9][A-Za-z0-9_.-]*$` (`Key128` / `DatasetKey`, paired with maxLength 64/128)
 * - `^[a-f0-9]{64}$` (`Digest`, exact 64 lowercase hex chars)
 * - `^[a-z][a-z0-9-]{0,63}$` (`EndpointId`)
 */
export const REVIEWED_CONFIG_SCHEMA_PATTERNS: ReadonlySet<string> = new Set([
  "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
  "^[a-f0-9]{64}$",
  "^[a-z][a-z0-9-]{0,63}$",
]);

/**
 * Envelope boundary separating how a backend advertised schema maps to the HTTP request body:
 * - `"direct"`: advertised schema validates the full request body (e.g. Dataset Builder `request_schema`).
 * - `"wrapped_spec"`: advertised schema validates `body.spec` inside `SubmitRequest`
 *   (`{ spec, retry_of_job_id? }`) (e.g. Training Recipe `spec_schema`).
 */
export type ConfigEnvelopeMode = "direct" | "wrapped_spec";

export type ConfigFieldNode =
  | {
      readonly kind: "scalar";
      readonly name: string;
      readonly path: readonly string[];
      readonly label: string;
      readonly description: string | null;
      readonly type: ScalarFieldType;
      readonly required: boolean;
      readonly readOnly: boolean;
      readonly minimum: number | null;
      readonly maximum: number | null;
      readonly exclusiveMinimum: number | null;
      readonly exclusiveMaximum: number | null;
      readonly minLength: number | null;
      readonly maxLength: number | null;
      readonly enumValues: readonly (string | number | boolean)[] | null;
      readonly constValue: string | number | boolean | null;
      readonly defaultValue: string | number | boolean | null;
    }
  | {
      readonly kind: "fixed_object";
      readonly name: string;
      readonly path: readonly string[];
      readonly label: string;
      readonly description: string | null;
      readonly required: boolean;
      readonly constObject: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "scalar_array";
      readonly name: string;
      readonly path: readonly string[];
      readonly label: string;
      readonly description: string | null;
      readonly itemType: ScalarFieldType;
      readonly required: boolean;
      readonly minItems: number | null;
      readonly maxItems: number | null;
      readonly itemMinimum: number | null;
      readonly itemMaximum: number | null;
      readonly defaultValue: readonly (string | number | boolean)[] | null;
    }
  | {
      readonly kind: "object_array";
      readonly name: string;
      readonly path: readonly string[];
      readonly label: string;
      readonly description: string | null;
      readonly required: boolean;
      readonly minItems: number | null;
      readonly maxItems: number | null;
      readonly itemFields: readonly Extract<ConfigFieldNode, { readonly kind: "scalar" }>[];
    }
  | {
      readonly kind: "object";
      readonly name: string;
      readonly path: readonly string[];
      readonly label: string;
      readonly description: string | null;
      readonly required: boolean;
      readonly fields: readonly ConfigFieldNode[];
    };

export type ConfigStructuredFormAnalysis =
  | { readonly supported: true; readonly fields: readonly ConfigFieldNode[] }
  | { readonly supported: false; readonly reason: string };

export interface FixedConstConstraint {
  readonly path: readonly string[];
  readonly expectedJson: string;
}

export interface CompiledConfigurationSchema {
  readonly supported: true;
  /** Unique resource+version schema identity (e.g. "builder:ebm-dataset-builder@2.0.0"). */
  readonly schemaIdentity: string;
  readonly envelopeMode: ConfigEnvelopeMode;
  readonly maxBodyBytes: number;
  readonly validate: ValidateFunction;
  readonly structuredForm: ConfigStructuredFormAnalysis;
  readonly fixedConstants: readonly FixedConstConstraint[];
}

export interface UnsupportedConfigurationSchema {
  readonly supported: false;
  readonly schemaIdentity: string;
  readonly envelopeMode: ConfigEnvelopeMode;
  readonly maxBodyBytes: number;
  readonly code: string;
  readonly reason: string;
}

export type PreparedConfigurationSchema =
  | CompiledConfigurationSchema
  | UnsupportedConfigurationSchema;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalarType(rawType: unknown): rawType is ScalarFieldType {
  return (
    rawType === "string" ||
    rawType === "integer" ||
    rawType === "number" ||
    rawType === "boolean"
  );
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function extractScalarField(
  schema: Record<string, unknown>,
  name: string,
  path: readonly string[],
  required: boolean,
  siblingConst: unknown,
  siblingDescription: string | null,
  siblingTitle: string | null,
): Extract<ConfigFieldNode, { readonly kind: "scalar" }> | null {
  const rawType = schema["type"];
  if (!isScalarType(rawType)) {
    return null;
  }
  const enumRaw = schema["enum"];
  let enumValues: readonly (string | number | boolean)[] | null = null;
  if (Array.isArray(enumRaw)) {
    if (
      !enumRaw.every(
        (v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
      )
    ) {
      return null;
    }
    enumValues = enumRaw;
  }
  const rawConst = siblingConst !== undefined ? siblingConst : schema["const"];
  const constValue =
    typeof rawConst === "string" || typeof rawConst === "number" || typeof rawConst === "boolean"
      ? rawConst
      : null;

  const rawDefault = schema["default"];
  const defaultValue =
    typeof rawDefault === "string" ||
    typeof rawDefault === "number" ||
    typeof rawDefault === "boolean"
      ? rawDefault
      : null;

  return {
    kind: "scalar",
    name,
    path,
    label: siblingTitle ?? (typeof schema["title"] === "string" ? schema["title"] : name),
    description:
      siblingDescription ??
      (typeof schema["description"] === "string" ? schema["description"] : null),
    type: rawType,
    required,
    readOnly: constValue !== null || schema["readOnly"] === true,
    minimum: typeof schema["minimum"] === "number" ? schema["minimum"] : null,
    maximum: typeof schema["maximum"] === "number" ? schema["maximum"] : null,
    exclusiveMinimum:
      typeof schema["exclusiveMinimum"] === "number" ? schema["exclusiveMinimum"] : null,
    exclusiveMaximum:
      typeof schema["exclusiveMaximum"] === "number" ? schema["exclusiveMaximum"] : null,
    minLength: typeof schema["minLength"] === "number" ? schema["minLength"] : null,
    maxLength: typeof schema["maxLength"] === "number" ? schema["maxLength"] : null,
    enumValues,
    constValue,
    defaultValue,
  };
}

/**
 * Analyze a validated runtime JSON Schema for structured configuration form rendering and
 * collect all fixed `const` constraints (including pinned object constants like Training `recipe`).
 *
 * Complex constructs not suited for simple form controls (such as 2D nested arrays in EBM CNN
 * `kernel_sizes` and `strides`) fail cleanly to `structuredForm: { supported: false, reason }`
 * while keeping validated Raw JSON mode fully active.
 */
export function analyzeConfigurationSchema(rawRoot: Record<string, unknown>): {
  readonly structuredForm: ConfigStructuredFormAnalysis;
  readonly fixedConstants: readonly FixedConstConstraint[];
} {
  const fixedConstants: FixedConstConstraint[] = [];
  let unsupportedReason: string | null = null;

  const walkProperties = (
    objSchema: Record<string, unknown>,
    basePath: readonly string[],
    depth: number,
  ): ConfigFieldNode[] | null => {
    if (depth > 8) {
      unsupportedReason = `Object nesting at '${basePath.join(".")}' exceeds structured form depth limit; use validated Raw JSON mode.`;
      return null;
    }
    const props = objSchema["properties"];
    if (!isPlainObject(props)) {
      unsupportedReason = `Schema node at '${basePath.join(".") || "/"}' does not define fixed properties; use validated Raw JSON mode.`;
      return null;
    }
    const reqSet = new Set(
      Array.isArray(objSchema["required"])
        ? objSchema["required"].filter((v): v is string => typeof v === "string")
        : [],
    );

    const nodes: ConfigFieldNode[] = [];
    for (const [key, rawField] of Object.entries(props)) {
      const fieldPath = [...basePath, key];
      const fieldPathText = fieldPath.join(".");
      if (!isPlainObject(rawField)) {
        unsupportedReason = `Field '${fieldPathText}' is not an object schema; use validated Raw JSON mode.`;
        return null;
      }

      const siblingConst = rawField["const"];
      const siblingDescription =
        typeof rawField["description"] === "string" ? rawField["description"] : null;
      const siblingTitle = typeof rawField["title"] === "string" ? rawField["title"] : null;
      const resolved = resolveLocalSchemaRef(rawRoot, rawField);
      const effectiveConst = siblingConst !== undefined ? siblingConst : resolved["const"];

      if (effectiveConst !== undefined) {
        fixedConstants.push({ path: fieldPath, expectedJson: stableJson(effectiveConst) });
      }

      // Pinned object constant (e.g. Training recipe `{ id, version }`): read-only fixed object.
      if (isPlainObject(effectiveConst)) {
        nodes.push({
          kind: "fixed_object",
          name: key,
          path: fieldPath,
          label: siblingTitle ?? (typeof resolved["title"] === "string" ? resolved["title"] : key),
          description:
            siblingDescription ??
            (typeof resolved["description"] === "string" ? resolved["description"] : null),
          required: reqSet.has(key),
          constObject: Object.freeze({ ...effectiveConst }),
        });
        continue;
      }

      const resolvedType = resolved["type"];
      if (isScalarType(resolvedType)) {
        const scalar = extractScalarField(
          resolved,
          key,
          fieldPath,
          reqSet.has(key),
          siblingConst,
          siblingDescription,
          siblingTitle,
        );
        if (!scalar) {
          unsupportedReason = `Scalar field '${fieldPathText}' uses unsupported constraints; use validated Raw JSON mode.`;
          return null;
        }
        nodes.push(scalar);
        continue;
      }

      if (resolvedType === "object" && isPlainObject(resolved["properties"])) {
        const children = walkProperties(resolved, fieldPath, depth + 1);
        if (children === null) {
          return null;
        }
        nodes.push({
          kind: "object",
          name: key,
          path: fieldPath,
          label: siblingTitle ?? (typeof resolved["title"] === "string" ? resolved["title"] : key),
          description:
            siblingDescription ??
            (typeof resolved["description"] === "string" ? resolved["description"] : null),
          required: reqSet.has(key),
          fields: children,
        });
        continue;
      }

      if (resolvedType === "array" && isPlainObject(resolved["items"])) {
        const itemResolved = resolveLocalSchemaRef(rawRoot, resolved["items"]);
        const itemType = itemResolved["type"];
        if (isScalarType(itemType)) {
          const defaultArr = Array.isArray(resolved["default"])
            ? resolved["default"].filter(
                (v): v is string | number | boolean =>
                  typeof v === "string" || typeof v === "number" || typeof v === "boolean",
              )
            : null;
          nodes.push({
            kind: "scalar_array",
            name: key,
            path: fieldPath,
            label:
              siblingTitle ?? (typeof resolved["title"] === "string" ? resolved["title"] : key),
            description:
              siblingDescription ??
              (typeof resolved["description"] === "string" ? resolved["description"] : null),
            itemType,
            required: reqSet.has(key),
            minItems: typeof resolved["minItems"] === "number" ? resolved["minItems"] : null,
            maxItems: typeof resolved["maxItems"] === "number" ? resolved["maxItems"] : null,
            itemMinimum:
              typeof itemResolved["minimum"] === "number" ? itemResolved["minimum"] : null,
            itemMaximum:
              typeof itemResolved["maximum"] === "number" ? itemResolved["maximum"] : null,
            defaultValue: defaultArr,
          });
          continue;
        }
        if (itemType === "object" && isPlainObject(itemResolved["properties"])) {
          const itemReqSet = new Set(
            Array.isArray(itemResolved["required"])
              ? itemResolved["required"].filter((v): v is string => typeof v === "string")
              : [],
          );
          const itemScalars: Extract<ConfigFieldNode, { readonly kind: "scalar" }>[] = [];
          for (const [subKey, rawSub] of Object.entries(itemResolved["properties"])) {
            if (!isPlainObject(rawSub)) {
              unsupportedReason = `Array item field '${fieldPathText}[].${subKey}' is not supported by structured form; use validated Raw JSON mode.`;
              return null;
            }
            const subResolved = resolveLocalSchemaRef(rawRoot, rawSub);
            const scalar = extractScalarField(
              subResolved,
              subKey,
              [...fieldPath, "*", subKey],
              itemReqSet.has(subKey),
              rawSub["const"],
              typeof rawSub["description"] === "string" ? rawSub["description"] : null,
              typeof rawSub["title"] === "string" ? rawSub["title"] : null,
            );
            if (!scalar) {
              unsupportedReason = `Array item field '${fieldPathText}[].${subKey}' uses nested structures; use validated Raw JSON mode.`;
              return null;
            }
            itemScalars.push(scalar);
          }
          nodes.push({
            kind: "object_array",
            name: key,
            path: fieldPath,
            label:
              siblingTitle ?? (typeof resolved["title"] === "string" ? resolved["title"] : key),
            description:
              siblingDescription ??
              (typeof resolved["description"] === "string" ? resolved["description"] : null),
            required: reqSet.has(key),
            minItems: typeof resolved["minItems"] === "number" ? resolved["minItems"] : null,
            maxItems: typeof resolved["maxItems"] === "number" ? resolved["maxItems"] : null,
            itemFields: itemScalars,
          });
          continue;
        }
        unsupportedReason = `Field '${fieldPathText}' uses nested arrays (array of ${String(itemType ?? "complex")}); use validated Raw JSON mode.`;
        return null;
      }

      unsupportedReason = `Field '${fieldPathText}' uses unsupported structured type '${String(resolvedType ?? "unknown")}'; use validated Raw JSON mode.`;
      return null;
    }

    return nodes;
  };

  // Walk fixed constants across the whole tree even if structured rendering later falls back.
  const collectConstantsOnly = (objSchema: Record<string, unknown>, basePath: readonly string[], depth: number) => {
    if (depth > 8 || !isPlainObject(objSchema["properties"])) return;
    for (const [key, rawField] of Object.entries(objSchema["properties"])) {
      if (!isPlainObject(rawField)) continue;
      const fieldPath = [...basePath, key];
      const resolved = resolveLocalSchemaRef(rawRoot, rawField);
      const effectiveConst = rawField["const"] !== undefined ? rawField["const"] : resolved["const"];
      if (effectiveConst !== undefined) {
        const expectedJson = stableJson(effectiveConst);
        if (!fixedConstants.some((c) => c.path.join(".") === fieldPath.join("."))) {
          fixedConstants.push({ path: fieldPath, expectedJson });
        }
      } else if (resolved["type"] === "object" && isPlainObject(resolved["properties"])) {
        collectConstantsOnly(resolved, fieldPath, depth + 1);
      }
    }
  };

  const rootResolved = resolveLocalSchemaRef(rawRoot, rawRoot);
  if (rootResolved["type"] !== "object" || !isPlainObject(rootResolved["properties"])) {
    return {
      structuredForm: {
        supported: false,
        reason: "Root configuration schema is not a fixed-property object; use validated Raw JSON mode.",
      },
      fixedConstants: Object.freeze(fixedConstants),
    };
  }

  const parsedFields = walkProperties(rootResolved, [], 0);
  collectConstantsOnly(rootResolved, [], 0);

  if (parsedFields === null) {
    return {
      structuredForm: {
        supported: false,
        reason: unsupportedReason ?? "Schema requires validated Raw JSON mode.",
      },
      fixedConstants: Object.freeze(fixedConstants),
    };
  }

  return {
    structuredForm: { supported: true, fields: Object.freeze(parsedFields) },
    fixedConstants: Object.freeze(fixedConstants),
  };
}

export interface PrepareConfigurationSchemaOptions {
  readonly schema: unknown;
  readonly schemaIdentity: string;
  readonly envelopeMode: ConfigEnvelopeMode;
  readonly maxBodyBytes?: number | undefined;
}

/**
 * Validate security limits and compile a runtime Dataset Builder (`request_schema`) or
 * Training Recipe (`spec_schema`) JSON Schema with strict Ajv 2020-12 semantics.
 */
export function prepareConfigurationSchema(
  options: PrepareConfigurationSchemaOptions,
): PreparedConfigurationSchema {
  const {
    schema,
    schemaIdentity,
    envelopeMode,
    maxBodyBytes = DEFAULT_CONFIG_MAX_BODY_BYTES,
  } = options;

  let safeSchema: Record<string, unknown>;
  try {
    safeSchema = assertSafeRuntimeSchema(schema, {
      allowedPatterns: REVIEWED_CONFIG_SCHEMA_PATTERNS,
    });
  } catch (error) {
    if (error instanceof SchemaSecurityError) {
      return {
        supported: false,
        schemaIdentity,
        envelopeMode,
        maxBodyBytes,
        code: error.code,
        reason: error.message,
      };
    }
    return {
      supported: false,
      schemaIdentity,
      envelopeMode,
      maxBodyBytes,
      code: "INVALID_SCHEMA",
      reason: "Runtime configuration schema failed safety validation.",
    };
  }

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
      schemaIdentity,
      envelopeMode,
      maxBodyBytes,
      code: "SCHEMA_COMPILE_FAILED",
      reason: "Runtime JSON Schema validator could not compile this configuration contract.",
    };
  }

  try {
    const analysis = analyzeConfigurationSchema(safeSchema);
    return {
      supported: true,
      schemaIdentity,
      envelopeMode,
      maxBodyBytes,
      validate,
      structuredForm: analysis.structuredForm,
      fixedConstants: analysis.fixedConstants,
    };
  } catch (error) {
    return {
      supported: false,
      schemaIdentity,
      envelopeMode,
      maxBodyBytes,
      code: error instanceof SchemaSecurityError ? error.code : "SCHEMA_ANALYSIS_FAILED",
      reason:
        error instanceof Error
          ? error.message
          : "Runtime configuration schema could not be analyzed safely.",
    };
  }
}

export interface ConfigurationDraft {
  readonly schemaIdentity: string;
  readonly rawText: string;
  readonly parsedValue: unknown;
  readonly parseError: string | null;
  /** Structured editor field paths currently holding incomplete or invalid raw input. */
  readonly incompleteFields?: Readonly<Record<string, string>> | undefined;
}

export interface EvaluatedConfigurationDraft {
  readonly schemaIdentityMismatch: boolean;
  readonly validJson: boolean;
  readonly schemaValid: boolean;
  readonly validationErrors: readonly string[];
  readonly serializedBody: string | null;
  readonly byteLength: number;
  readonly maxBodyBytes: number;
  readonly exceedsByteLimit: boolean;
  readonly canSubmit: boolean;
}

/** Create a lossless configuration draft initialized from a backend `submit_example`. */
export function createConfigDraftFromExample(
  example: Record<string, unknown>,
  schemaIdentity: string,
): ConfigurationDraft {
  if (hasNonFiniteNumber(example)) {
    return {
      schemaIdentity,
      rawText: "",
      parsedValue: null,
      parseError: "Configuration example contains non-finite numeric values (NaN or Infinity).",
    };
  }
  const cloned = structuredClone(example) as unknown;
  return {
    schemaIdentity,
    rawText: JSON.stringify(cloned, null, 2),
    parsedValue: cloned,
    parseError: null,
  };
}

/** Update a configuration draft from edited Raw JSON text without dropping or coercing fields. */
export function updateConfigDraftRawText(
  draft: ConfigurationDraft,
  rawText: string,
): ConfigurationDraft {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    return {
      schemaIdentity: draft.schemaIdentity,
      rawText,
      parsedValue: parsed,
      parseError: null,
    };
  } catch (error) {
    return {
      schemaIdentity: draft.schemaIdentity,
      rawText,
      parsedValue: null,
      parseError: error instanceof Error ? error.message : "Invalid JSON syntax",
    };
  }
}

/**
 * Record an incomplete or invalid structured-editor field error on the draft without
 * silently coercing or corrupting the underlying JSON payload. Blocks submission until
 * the field is repaired or replaced via Raw JSON.
 */
export function setConfigDraftFieldError(
  draft: ConfigurationDraft,
  path: readonly string[],
  errorMessage: string,
): ConfigurationDraft {
  const key = path.join(".");
  const nextErrors: Record<string, string> = {
    ...(draft.incompleteFields ?? {}),
    [key]: errorMessage,
  };
  return {
    ...draft,
    incompleteFields: Object.freeze(nextErrors),
  };
}

function clearIncompleteFieldKey(
  incompleteFields: Readonly<Record<string, string>> | undefined,
  key: string,
): Readonly<Record<string, string>> | undefined {
  if (!incompleteFields || !(key in incompleteFields)) {
    return incompleteFields;
  }
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(incompleteFields)) {
    if (k !== key) {
      next[k] = v;
    }
  }
  return Object.keys(next).length > 0 ? Object.freeze(next) : undefined;
}

function getValueAtPath(root: unknown, path: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const segment of path) {
    if (!isPlainObject(cursor) || !(segment in cursor)) {
      return undefined;
    }
    cursor = cursor[segment];
  }
  return cursor;
}

/**
 * Update a value at an explicit nested path inside the configuration draft (inside `spec`
 * automatically when `envelopeMode === "wrapped_spec"`). Preserves all unrelated fields and
 * refuses non-finite numeric values or fixed `const` overrides.
 */
export function updateConfigDraftField(
  draft: ConfigurationDraft,
  prepared: CompiledConfigurationSchema,
  path: readonly string[],
  nextValue: unknown,
): ConfigurationDraft {
  if (draft.parseError !== null || !isPlainObject(draft.parsedValue)) {
    return draft;
  }
  if (hasNonFiniteNumber(nextValue) || hasNonFiniteNumber(draft.parsedValue)) {
    return {
      schemaIdentity: draft.schemaIdentity,
      rawText: draft.rawText,
      parsedValue: null,
      parseError: "Non-finite numeric value (NaN or Infinity) is not permitted in JSON payloads.",
    };
  }
  // Prevent structured edits from contradicting fixed schema constants (e.g. builder_version, recipe).
  const targetPathStr = path.join(".");
  if (prepared.fixedConstants.some((c) => c.path.join(".") === targetPathStr)) {
    return draft;
  }

  const clone = structuredClone(draft.parsedValue) as Record<string, unknown>;
  const rootTarget: Record<string, unknown> =
    prepared.envelopeMode === "wrapped_spec"
      ? isPlainObject(clone["spec"])
        ? (clone["spec"] as Record<string, unknown>)
        : ((clone["spec"] = {}), clone["spec"] as Record<string, unknown>)
      : clone;

  let cursor: Record<string, unknown> = rootTarget;
  for (let i = 0; i < path.length - 1; i += 1) {
    const seg = path[i]!;
    if (!isPlainObject(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  const leaf = path[path.length - 1];
  if (!leaf) {
    return draft;
  }
  cursor[leaf] = structuredClone(nextValue);

  const nextIncomplete = clearIncompleteFieldKey(draft.incompleteFields, targetPathStr);
  return {
    schemaIdentity: draft.schemaIdentity,
    rawText: JSON.stringify(clone, null, 2),
    parsedValue: clone,
    parseError: null,
    ...(nextIncomplete ? { incompleteFields: nextIncomplete } : {}),
  };
}

/**
 * Validate a configuration draft against a compiled Builder (`"direct"`) or Training Recipe
 * (`"wrapped_spec"`) schema contract, enforcing schema identity match, finite numbers,
 * UTF-8 byte budget, envelope shape, and fixed constants.
 */
export function evaluateConfigDraft(
  draft: ConfigurationDraft,
  prepared: PreparedConfigurationSchema,
): EvaluatedConfigurationDraft {
  const schemaIdentityMismatch = draft.schemaIdentity !== prepared.schemaIdentity;

  if (draft.parseError !== null) {
    const rawBytes = measureUtf8Bytes(draft.rawText);
    return {
      schemaIdentityMismatch,
      validJson: false,
      schemaValid: false,
      validationErrors: [`JSON syntax error: ${draft.parseError}`],
      serializedBody: null,
      byteLength: rawBytes,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit: rawBytes > prepared.maxBodyBytes,
      canSubmit: false,
    };
  }

  if (hasNonFiniteNumber(draft.parsedValue)) {
    const rawBytes = measureUtf8Bytes(draft.rawText);
    return {
      schemaIdentityMismatch,
      validJson: false,
      schemaValid: false,
      validationErrors: ["Payload contains non-finite numeric values (NaN or Infinity)."],
      serializedBody: null,
      byteLength: rawBytes,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit: rawBytes > prepared.maxBodyBytes,
      canSubmit: false,
    };
  }

  const serializedBody = JSON.stringify(draft.parsedValue);
  const byteLength = measureUtf8Bytes(serializedBody);
  const exceedsByteLimit = byteLength > prepared.maxBodyBytes;

  if (schemaIdentityMismatch) {
    return {
      schemaIdentityMismatch: true,
      validJson: true,
      schemaValid: false,
      validationErrors: [
        `Draft belongs to '${draft.schemaIdentity}' and must be reset for '${prepared.schemaIdentity}'.`,
      ],
      serializedBody,
      byteLength,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit,
      canSubmit: false,
    };
  }

  if (!prepared.supported) {
    return {
      schemaIdentityMismatch: false,
      validJson: true,
      schemaValid: false,
      validationErrors: [prepared.reason],
      serializedBody,
      byteLength,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit,
      canSubmit: false,
    };
  }

  if (exceedsByteLimit) {
    return {
      schemaIdentityMismatch: false,
      validJson: true,
      schemaValid: false,
      validationErrors: [
        `Serialized UTF-8 payload (${byteLength} bytes) exceeds limit (${prepared.maxBodyBytes} bytes).`,
      ],
      serializedBody,
      byteLength,
      maxBodyBytes: prepared.maxBodyBytes,
      exceedsByteLimit: true,
      canSubmit: false,
    };
  }

  const validationErrors: string[] = [];
  let targetToValidate: unknown = draft.parsedValue;

  if (prepared.envelopeMode === "wrapped_spec") {
    if (!isPlainObject(draft.parsedValue)) {
      return {
        schemaIdentityMismatch: false,
        validJson: true,
        schemaValid: false,
        validationErrors: ["Training submission body must be a JSON object with a 'spec' field."],
        serializedBody,
        byteLength,
        maxBodyBytes: prepared.maxBodyBytes,
        exceedsByteLimit: false,
        canSubmit: false,
      };
    }
    const allowedEnvelopeKeys = new Set(["spec", "retry_of_job_id"]);
    for (const key of Object.keys(draft.parsedValue)) {
      if (!allowedEnvelopeKeys.has(key)) {
        validationErrors.push(`Unexpected top-level field '${key}' in SubmitRequest envelope.`);
      }
    }
    const retryOf = draft.parsedValue["retry_of_job_id"];
    if (
      retryOf !== undefined &&
      retryOf !== null &&
      (typeof retryOf !== "string" || retryOf.length < 1 || retryOf.length > 64)
    ) {
      validationErrors.push(
        "/retry_of_job_id: must be null or a non-empty string (1-64 characters).",
      );
    }
    if (!isPlainObject(draft.parsedValue["spec"])) {
      validationErrors.push("/spec: must be an object matching the recipe spec_schema.");
      return {
        schemaIdentityMismatch: false,
        validJson: true,
        schemaValid: false,
        validationErrors,
        serializedBody,
        byteLength,
        maxBodyBytes: prepared.maxBodyBytes,
        exceedsByteLimit: false,
        canSubmit: false,
      };
    }
    targetToValidate = draft.parsedValue["spec"];
  }

  let ajvValid = false;
  try {
    ajvValid = Boolean(prepared.validate(targetToValidate));
    if (!ajvValid) {
      validationErrors.push(...formatAjvErrors(prepared.validate.errors));
    }
  } catch {
    ajvValid = false;
    validationErrors.push("Runtime JSON Schema validation failed unexpectedly; submission blocked.");
  }

  // Verify fixed schema constants were not overwritten via Raw JSON editing.
  for (const constraint of prepared.fixedConstants) {
    const actual = getValueAtPath(targetToValidate, constraint.path);
    if (actual !== undefined && stableJson(actual) !== constraint.expectedJson) {
      validationErrors.push(
        `/${constraint.path.join("/")}: must remain fixed at ${constraint.expectedJson}.`,
      );
    }
  }

  // Block submission whenever any structured editor input is currently empty/incomplete or invalid.
  if (draft.incompleteFields) {
    for (const [fieldPath, errorReason] of Object.entries(draft.incompleteFields)) {
      validationErrors.push(`/${fieldPath.replaceAll(".", "/")}: ${errorReason}`);
    }
  }

  const schemaValid = ajvValid && validationErrors.length === 0;
  return {
    schemaIdentityMismatch: false,
    validJson: true,
    schemaValid,
    validationErrors,
    serializedBody,
    byteLength,
    maxBodyBytes: prepared.maxBodyBytes,
    exceedsByteLimit: false,
    canSubmit: schemaValid,
  };
}
