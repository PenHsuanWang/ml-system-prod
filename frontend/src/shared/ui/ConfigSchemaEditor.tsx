/**
 * Minimal reusable schema-driven configuration editor with structured form rendering and
 * validated Raw JSON fallback (FE05-T03 / A2-FIX Finding 05).
 *
 * - Preserves incomplete or invalid raw input text without silently coercing empty numeric
 *   inputs to `0`, discarding empty comma-separated array items, or turning invalid text into `false`.
 * - Records structured field errors on `ConfigurationDraft.incompleteFields` so submission
 *   remains blocked until all fields are valid.
 * - Preserves fixed constants, Ajv schema validation, and lossless Validated Raw JSON fallback.
 */

import { useEffect, useState } from "react";

import {
  evaluateConfigDraft,
  setConfigDraftFieldError,
  updateConfigDraftField,
  updateConfigDraftRawText,
  type CompiledConfigurationSchema,
  type ConfigFieldNode,
  type ConfigurationDraft,
  type EvaluatedConfigurationDraft,
  type PreparedConfigurationSchema,
} from "../schema/configurationSchema";
import { selectEnumOptionByIndex, type ScalarFieldType } from "../schema/predictionSchema";
import { Button } from "./Button";
import { FieldPrimitive } from "./FieldPrimitive";
import { ErrorState } from "./StateViews";
import { StatusIndicator } from "./StatusIndicator";

export interface ConfigSchemaEditorProps {
  readonly prepared: PreparedConfigurationSchema;
  readonly draft: ConfigurationDraft;
  readonly onDraftChange: (nextDraft: ConfigurationDraft) => void;
  readonly onResetExample?: (() => void) | undefined;
  readonly title?: string | undefined;
  readonly testId?: string | undefined;
}

const STRICT_INTEGER_RE = /^[+-]?\d+$/;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export type StrictParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

/**
 * Strictly parse a numeric structured-form input.
 * Rejects empty strings (NEVER coerces `""` to `0`), partial signs/decimals, non-integers
 * when `integerOnly` is true, and non-finite values.
 */
export function parseStrictNumericInput(
  raw: string,
  integerOnly: boolean,
): StrictParseResult<number> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: integerOnly
        ? "Integer value is required (input is empty)."
        : "Numeric value is required (input is empty).",
    };
  }
  const pattern = integerOnly ? STRICT_INTEGER_RE : STRICT_NUMBER_RE;
  if (!pattern.test(trimmed)) {
    return {
      ok: false,
      error: integerOnly
        ? `Invalid integer '${trimmed}'.`
        : `Invalid finite number '${trimmed}'.`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || (integerOnly && !Number.isInteger(parsed))) {
    return {
      ok: false,
      error: integerOnly
        ? `Integer value '${trimmed}' is out of finite integer range.`
        : `Numeric value '${trimmed}' is not finite.`,
    };
  }
  return { ok: true, value: parsed };
}

/**
 * Strictly parse a boolean token (`"true"` or `"false"` only).
 * Rejects empty or arbitrary text (NEVER silently coerces invalid text to `false`).
 */
export function parseStrictBooleanToken(raw: string): StrictParseResult<boolean> {
  const trimmed = raw.trim();
  if (trimmed === "true") {
    return { ok: true, value: true };
  }
  if (trimmed === "false") {
    return { ok: true, value: false };
  }
  return {
    ok: false,
    error: `Invalid boolean token '${trimmed}'; expected exact 'true' or 'false'.`,
  };
}

/**
 * Strictly parse a comma-separated 1D scalar array input without silently dropping empty
 * entries or coercing invalid tokens.
 */
export function parseStrictScalarArrayInput(
  raw: string,
  itemType: ScalarFieldType,
): StrictParseResult<readonly (string | number | boolean)[]> {
  if (raw.trim().length === 0) {
    return { ok: true, value: [] };
  }
  const segments = raw.split(",");
  const parsedValues: (string | number | boolean)[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const token = segments[i]!.trim();
    if (token.length === 0) {
      return {
        ok: false,
        error: `Array entry #${i + 1} is empty; remove trailing/extra commas or enter a valid ${itemType}.`,
      };
    }
    if (itemType === "integer" || itemType === "number") {
      const num = parseStrictNumericInput(token, itemType === "integer");
      if (!num.ok) {
        return { ok: false, error: `Array entry #${i + 1}: ${num.error}` };
      }
      parsedValues.push(num.value);
    } else if (itemType === "boolean") {
      const bool = parseStrictBooleanToken(token);
      if (!bool.ok) {
        return { ok: false, error: `Array entry #${i + 1}: ${bool.error}` };
      }
      parsedValues.push(bool.value);
    } else {
      parsedValues.push(token);
    }
  }

  return { ok: true, value: parsedValues };
}

/**
 * Pure structured-editor change handler used by `ConfigSchemaEditor` and unit tests.
 * Updates the draft when input parses strictly, or marks the draft field incomplete/invalid
 * without coercing or corrupting the JSON payload.
 */
export function applyStructuredInputChange(params: {
  readonly draft: ConfigurationDraft;
  readonly prepared: CompiledConfigurationSchema;
  readonly node: Extract<ConfigFieldNode, { readonly kind: "scalar" | "scalar_array" }>;
  readonly rawValue: string;
}): {
  readonly nextDraft: ConfigurationDraft;
  readonly preservedRawText: string | null;
} {
  const { draft, prepared, node, rawValue } = params;

  if (node.kind === "scalar_array") {
    const parsed = parseStrictScalarArrayInput(rawValue, node.itemType);
    if (!parsed.ok) {
      return {
        nextDraft: setConfigDraftFieldError(draft, node.path, parsed.error),
        preservedRawText: rawValue,
      };
    }
    return {
      nextDraft: updateConfigDraftField(draft, prepared, node.path, parsed.value),
      preservedRawText: rawValue,
    };
  }

  if (node.type === "integer" || node.type === "number") {
    const parsed = parseStrictNumericInput(rawValue, node.type === "integer");
    if (!parsed.ok) {
      return {
        nextDraft: setConfigDraftFieldError(draft, node.path, parsed.error),
        preservedRawText: rawValue,
      };
    }
    return {
      nextDraft: updateConfigDraftField(draft, prepared, node.path, parsed.value),
      preservedRawText: rawValue,
    };
  }

  return {
    nextDraft: updateConfigDraftField(draft, prepared, node.path, rawValue),
    preservedRawText: null,
  };
}

function readDraftTarget(
  draft: ConfigurationDraft,
  prepared: CompiledConfigurationSchema,
): Record<string, unknown> | null {
  if (
    draft.parseError !== null ||
    typeof draft.parsedValue !== "object" ||
    draft.parsedValue === null
  ) {
    return null;
  }
  const obj = draft.parsedValue as Record<string, unknown>;
  if (prepared.envelopeMode === "wrapped_spec") {
    const spec = obj["spec"];
    return typeof spec === "object" && spec !== null && !Array.isArray(spec)
      ? (spec as Record<string, unknown>)
      : null;
  }
  return obj;
}

function readValueAtPath(root: Record<string, unknown> | null, path: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const seg of path) {
    if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

function formatBoundsHint(field: Extract<ConfigFieldNode, { readonly kind: "scalar" }>): string | null {
  const parts: string[] = [];
  if (field.description) parts.push(field.description);
  if (field.minimum !== null || field.maximum !== null) {
    parts.push(`Range: [${field.minimum ?? "-∞"}, ${field.maximum ?? "∞"}]`);
  }
  if (field.exclusiveMinimum !== null) parts.push(`> ${field.exclusiveMinimum}`);
  if (field.exclusiveMaximum !== null) parts.push(`< ${field.exclusiveMaximum}`);
  if (field.minLength !== null || field.maxLength !== null) {
    parts.push(`Length: ${field.minLength ?? 0}–${field.maxLength ?? "∞"}`);
  }
  if (field.defaultValue !== null) parts.push(`Default: ${String(field.defaultValue)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

interface RawFieldOverride {
  readonly rawText: string;
  readonly expectedDraftRawText: string;
  readonly expectedIncompleteError: string | undefined;
  readonly emittedDraft: ConfigurationDraft;
}

function isRawFieldOverrideCurrent(
  override: RawFieldOverride | undefined,
  draft: ConfigurationDraft,
  fieldKey: string,
): boolean {
  if (!override) {
    return false;
  }
  if (draft.rawText !== override.expectedDraftRawText) {
    return false;
  }
  const currentFieldError = draft.incompleteFields?.[fieldKey];
  if (currentFieldError !== override.expectedIncompleteError) {
    return false;
  }
  if (override.expectedIncompleteError === undefined && draft !== override.emittedDraft) {
    return false;
  }
  return true;
}

export function ConfigSchemaEditor(props: ConfigSchemaEditorProps) {
  const {
    prepared,
    draft,
    onDraftChange,
    onResetExample,
    title = "Configuration Draft",
    testId = "config-schema-editor",
  } = props;

  const structuredAvailable = prepared.supported && prepared.structuredForm.supported;
  const [requestedMode, setRequestedMode] = useState<"structured" | "json">(
    structuredAvailable ? "structured" : "json",
  );
  const [rawFieldInputs, setRawFieldInputs] = useState<Readonly<Record<string, RawFieldOverride>>>(
    {},
  );

  // Reset local raw text overrides when schema identity changes.
  useEffect(() => {
    setRawFieldInputs({});
  }, [prepared.schemaIdentity]);

  // F05-R1: Prune any local raw overrides invalidated by parent-driven draft replacement
  // (even when `prepared.schemaIdentity` stays identical) so stale text can never linger or resurface.
  useEffect(() => {
    setRawFieldInputs((prev) => {
      const entries = Object.entries(prev);
      if (entries.length === 0) {
        return prev;
      }
      let changed = false;
      const next: Record<string, RawFieldOverride> = {};
      for (const [key, override] of entries) {
        if (isRawFieldOverrideCurrent(override, draft, key)) {
          next[key] = override;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [draft]);

  const effectiveMode: "structured" | "json" =
    structuredAvailable && draft.parseError === null ? requestedMode : "json";

  const evaluation: EvaluatedConfigurationDraft = evaluateConfigDraft(draft, prepared);

  if (!prepared.supported) {
    return (
      <section className="ml-card" data-testid={testId}>
        <h3 className="ml-card-title">{title}</h3>
        <ErrorState
          title={`Unsupported Configuration Schema (${prepared.code})`}
          message={prepared.reason}
          testId={`${testId}-unsupported-schema`}
        />
      </section>
    );
  }

  const rootTarget = readDraftTarget(draft, prepared);

  const renderFieldNode = (node: ConfigFieldNode) => {
    const fieldKey = node.path.join(".");
    const fieldId = `cfg-${node.path.join("-")}`;
    const fieldError = draft.incompleteFields?.[fieldKey];

    if (node.kind === "fixed_object") {
      return (
        <div key={fieldId} className="ml-notice" style={{ marginBottom: 10 }}>
          <strong>{node.label} (fixed)</strong>
          {node.description && (
            <p style={{ margin: "2px 0 4px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
              {node.description}
            </p>
          )}
          <code data-testid={`fixed-${fieldKey}`}>{JSON.stringify(node.constObject)}</code>
        </div>
      );
    }

    if (node.kind === "object") {
      return (
        <fieldset
          key={fieldId}
          style={{
            border: "1px solid var(--ml-border-subtle)",
            borderRadius: 6,
            padding: 12,
            marginBottom: 12,
          }}
        >
          <legend style={{ fontWeight: 600, fontSize: 13 }}>{node.label}</legend>
          {node.description && (
            <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
              {node.description}
            </p>
          )}
          {node.fields.map((child) => renderFieldNode(child))}
        </fieldset>
      );
    }

    if (node.kind === "scalar_array") {
      const currentVal = readValueAtPath(rootTarget, node.path);
      const formattedVal = Array.isArray(currentVal) ? currentVal.join(", ") : "";
      const activeOverride = rawFieldInputs[fieldKey];
      const displayText = isRawFieldOverrideCurrent(activeOverride, draft, fieldKey)
        ? activeOverride!.rawText
        : formattedVal;
      const boundsText = [
        node.description,
        node.minItems !== null || node.maxItems !== null
          ? `Items: ${node.minItems ?? 0}–${node.maxItems ?? "∞"}`
          : null,
        node.itemMinimum !== null || node.itemMaximum !== null
          ? `Element range: [${node.itemMinimum ?? "-∞"}, ${node.itemMaximum ?? "∞"}]`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");

      return (
        <FieldPrimitive
          key={fieldId}
          id={fieldId}
          label={`${node.label} (comma-separated ${node.itemType}[])`}
          required={node.required}
          {...(boundsText ? { hint: boundsText } : {})}
          {...(fieldError ? { error: fieldError } : {})}
        >
          <input
            id={fieldId}
            className="ml-input"
            type="text"
            data-testid={`field-${fieldKey}`}
            value={displayText}
            onChange={(e) => {
              const res = applyStructuredInputChange({
                draft,
                prepared,
                node,
                rawValue: e.target.value,
              });
              setRawFieldInputs((prev) => ({
                ...prev,
                [fieldKey]: {
                  rawText: res.preservedRawText ?? e.target.value,
                  expectedDraftRawText: res.nextDraft.rawText,
                  expectedIncompleteError: res.nextDraft.incompleteFields?.[fieldKey],
                  emittedDraft: res.nextDraft,
                },
              }));
              onDraftChange(res.nextDraft);
            }}
          />
        </FieldPrimitive>
      );
    }

    if (node.kind === "object_array") {
      const currentVal = readValueAtPath(rootTarget, node.path);
      const itemCount = Array.isArray(currentVal) ? currentVal.length : 0;
      return (
        <div key={fieldId} className="ml-notice" style={{ marginBottom: 10 }}>
          <strong>
            {node.label} ({itemCount} item(s))
          </strong>
          <p style={{ margin: "4px 0 0 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            Bound resource array ({node.minItems ?? 0}–{node.maxItems ?? "∞"} items). Select items
            via the domain resource picker or inspect in Validated Raw JSON mode.
          </p>
        </div>
      );
    }

    // Scalar field
    const currentVal = readValueAtPath(rootTarget, node.path);
    const hint = formatBoundsHint(node);

    if (node.readOnly || node.constValue !== null) {
      return (
        <FieldPrimitive
          key={fieldId}
          id={fieldId}
          label={`${node.label} (fixed)`}
          required={node.required}
          {...(hint ? { hint } : {})}
        >
          <input
            id={fieldId}
            className="ml-input"
            type="text"
            readOnly
            disabled
            data-testid={`field-${fieldKey}`}
            value={String(node.constValue ?? currentVal ?? "")}
          />
        </FieldPrimitive>
      );
    }

    if (node.enumValues) {
      const selectedIdx = node.enumValues.findIndex((v) => v === currentVal);
      return (
        <FieldPrimitive
          key={fieldId}
          id={fieldId}
          label={node.label}
          required={node.required}
          {...(hint ? { hint } : {})}
        >
          <select
            id={fieldId}
            className="ml-input"
            data-testid={`field-${fieldKey}`}
            value={selectedIdx >= 0 ? String(selectedIdx) : ""}
            onChange={(e) => {
              const resolved = selectEnumOptionByIndex(node.enumValues!, e.target.value);
              if (resolved !== undefined) {
                onDraftChange(updateConfigDraftField(draft, prepared, node.path, resolved));
              }
            }}
          >
            {node.enumValues.map((opt, idx) => (
              <option key={String(opt)} value={String(idx)}>
                {String(opt)}
              </option>
            ))}
          </select>
        </FieldPrimitive>
      );
    }

    if (node.type === "boolean") {
      return (
        <div key={fieldId} style={{ marginBottom: 10 }}>
          <label htmlFor={fieldId} style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <input
              id={fieldId}
              type="checkbox"
              data-testid={`field-${fieldKey}`}
              checked={Boolean(currentVal)}
              onChange={(e) =>
                onDraftChange(updateConfigDraftField(draft, prepared, node.path, e.target.checked))
              }
            />
            <span>{node.label}</span>
          </label>
          {hint && (
            <div style={{ fontSize: 12, color: "var(--ml-ink-secondary)", marginTop: 2 }}>{hint}</div>
          )}
        </div>
      );
    }

    const isNumeric = node.type === "integer" || node.type === "number";
    const formattedScalar =
      currentVal === undefined || currentVal === null ? "" : String(currentVal);
    const activeScalarOverride = isNumeric ? rawFieldInputs[fieldKey] : undefined;
    const displayScalar =
      isNumeric && isRawFieldOverrideCurrent(activeScalarOverride, draft, fieldKey)
        ? activeScalarOverride!.rawText
        : formattedScalar;

    return (
      <FieldPrimitive
        key={fieldId}
        id={fieldId}
        label={node.label}
        required={node.required}
        {...(hint ? { hint } : {})}
        {...(fieldError ? { error: fieldError } : {})}
      >
        <input
          id={fieldId}
          className="ml-input"
          type={isNumeric ? "text" : "text"}
          inputMode={node.type === "integer" ? "numeric" : isNumeric ? "decimal" : undefined}
          data-testid={`field-${fieldKey}`}
          value={displayScalar}
          onChange={(e) => {
            const res = applyStructuredInputChange({
              draft,
              prepared,
              node,
              rawValue: e.target.value,
            });
            if (isNumeric) {
              setRawFieldInputs((prev) => ({
                ...prev,
                [fieldKey]: {
                  rawText: res.preservedRawText ?? e.target.value,
                  expectedDraftRawText: res.nextDraft.rawText,
                  expectedIncompleteError: res.nextDraft.incompleteFields?.[fieldKey],
                  emittedDraft: res.nextDraft,
                },
              }));
            }
            onDraftChange(res.nextDraft);
          }}
        />
      </FieldPrimitive>
    );
  };

  return (
    <section className="ml-card" data-testid={testId}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 10,
        }}
      >
        <h3 className="ml-card-title" style={{ margin: 0 }}>
          {title}
        </h3>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <StatusIndicator
            label={evaluation.canSubmit ? "valid" : "invalid"}
            tone={evaluation.canSubmit ? "ok" : "warn"}
            testId={`${testId}-validation-status`}
          />
          <span style={{ fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            <code>
              {evaluation.byteLength}/{evaluation.maxBodyBytes} bytes
            </code>
          </span>
          {structuredAvailable && (
            <Button
              size="sm"
              variant={effectiveMode === "structured" ? "primary" : "secondary"}
              onClick={() => setRequestedMode("structured")}
              disabled={draft.parseError !== null}
              data-testid={`${testId}-mode-structured`}
            >
              Structured Form
            </Button>
          )}
          <Button
            size="sm"
            variant={effectiveMode === "json" ? "primary" : "secondary"}
            onClick={() => setRequestedMode("json")}
            data-testid={`${testId}-mode-json`}
          >
            Validated Raw JSON
          </Button>
          {onResetExample && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setRawFieldInputs({});
                onResetExample();
              }}
            >
              Reset Example
            </Button>
          )}
        </div>
      </div>

      {!prepared.structuredForm.supported && (
        <div
          className="ml-notice ml-notice-info"
          style={{ fontSize: 12 }}
          data-testid={`${testId}-raw-fallback-reason`}
        >
          Structured form fallback active: {prepared.structuredForm.reason} Raw JSON remains
          strictly schema-validated before submission.
        </div>
      )}

      {effectiveMode === "structured" && prepared.structuredForm.supported ? (
        <div data-testid={`${testId}-structured-view`}>
          {prepared.structuredForm.fields.map((node) => renderFieldNode(node))}
        </div>
      ) : (
        <div data-testid={`${testId}-raw-json-view`}>
          <FieldPrimitive
            id={`${testId}-textarea`}
            label="Configuration JSON Payload"
            hint={`Envelope mode: ${prepared.envelopeMode}. Exact structure is preserved with zero silent coercion or truncation.`}
          >
            <textarea
              id={`${testId}-textarea`}
              className="ml-input"
              rows={12}
              style={{ fontFamily: "monospace", width: "100%" }}
              data-testid={`${testId}-raw-json-input`}
              value={draft.rawText}
              onChange={(e) => {
                setRawFieldInputs({});
                onDraftChange(updateConfigDraftRawText(draft, e.target.value));
              }}
            />
          </FieldPrimitive>
        </div>
      )}

      {evaluation.validationErrors.length > 0 && (
        <div
          role="alert"
          className="ml-notice ml-notice-danger"
          style={{ marginTop: 10, fontSize: 12 }}
          data-testid={`${testId}-errors`}
        >
          <strong>Validation issues (submission blocked):</strong>
          <ul style={{ margin: "4px 0 0 0", paddingLeft: 18 }}>
            {evaluation.validationErrors.map((err, idx) => (
              <li key={`${idx}-${err}`}>{err}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
