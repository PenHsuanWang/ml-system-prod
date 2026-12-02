/**
 * Minimal reusable schema-driven configuration editor with structured form rendering and
 * validated Raw JSON fallback (FE05-T03).
 *
 * Designed for Dataset Builder (`request_schema`) and Training Recipe (`spec_schema`)
 * consumers. Never invents defaults, never allows editing fixed constants, never bypasses
 * schema validation in Raw JSON mode, and never auto-submits.
 */

import { useState } from "react";

import {
  evaluateConfigDraft,
  updateConfigDraftField,
  updateConfigDraftRawText,
  type CompiledConfigurationSchema,
  type ConfigFieldNode,
  type ConfigurationDraft,
  type EvaluatedConfigurationDraft,
  type PreparedConfigurationSchema,
} from "../schema/configurationSchema";
import { selectEnumOptionByIndex } from "../schema/predictionSchema";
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

function readDraftTarget(
  draft: ConfigurationDraft,
  prepared: CompiledConfigurationSchema,
): Record<string, unknown> | null {
  if (draft.parseError !== null || typeof draft.parsedValue !== "object" || draft.parsedValue === null) {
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
    const fieldId = `cfg-${node.path.join("-")}`;

    if (node.kind === "fixed_object") {
      return (
        <div key={fieldId} className="ml-notice" style={{ marginBottom: 10 }}>
          <strong>{node.label} (fixed)</strong>
          {node.description && (
            <p style={{ margin: "2px 0 4px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
              {node.description}
            </p>
          )}
          <code data-testid={`fixed-${node.path.join(".")}`}>{JSON.stringify(node.constObject)}</code>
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
      const displayText = Array.isArray(currentVal) ? currentVal.join(", ") : "";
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
        >
          <input
            id={fieldId}
            className="ml-input"
            type="text"
            data-testid={`field-${node.path.join(".")}`}
            value={displayText}
            onChange={(e) => {
              const parts = e.target.value
                .split(",")
                .map((s) => s.trim())
                .filter((s) => s.length > 0);
              const parsedItems = parts.map((raw) => {
                if (node.itemType === "integer" || node.itemType === "number") {
                  return Number(raw);
                }
                if (node.itemType === "boolean") {
                  return raw === "true";
                }
                return raw;
              });
              onDraftChange(updateConfigDraftField(draft, prepared, node.path, parsedItems));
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
            data-testid={`field-${node.path.join(".")}`}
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
            data-testid={`field-${node.path.join(".")}`}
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
              data-testid={`field-${node.path.join(".")}`}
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
    return (
      <FieldPrimitive
        key={fieldId}
        id={fieldId}
        label={node.label}
        required={node.required}
        {...(hint ? { hint } : {})}
      >
        <input
          id={fieldId}
          className="ml-input"
          type={isNumeric ? "number" : "text"}
          step={node.type === "integer" ? 1 : "any"}
          data-testid={`field-${node.path.join(".")}`}
          value={currentVal === undefined || currentVal === null ? "" : String(currentVal)}
          onChange={(e) => {
            const nextVal = isNumeric ? Number(e.target.value) : e.target.value;
            onDraftChange(updateConfigDraftField(draft, prepared, node.path, nextVal));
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
            <Button size="sm" variant="ghost" onClick={onResetExample}>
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
              onChange={(e) => onDraftChange(updateConfigDraftRawText(draft, e.target.value))}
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
