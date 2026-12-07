/** Accessible basic form field presentation wrapper (FE04-T04 / UX-PR01). */

import type { ReactNode } from "react";

export interface FieldPrimitiveProps {
  readonly id: string;
  readonly label: string;
  readonly required?: boolean;
  readonly hint?: string;
  readonly error?: string | null;
  readonly children: ReactNode;
}

export function FieldPrimitive(props: FieldPrimitiveProps) {
  const { id, label, required = false, hint, error, children } = props;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const fieldClass = error ? "ml-field ml-field-invalid" : "ml-field";

  return (
    <div className={fieldClass}>
      <label htmlFor={id} className="ml-field-label">
        {label}
        {required && (
          <span className="ml-field-required" aria-hidden="true">
            {" "}
            *
          </span>
        )}
      </label>
      {children}
      {hint && (
        <span id={hintId} className="ml-field-hint">
          {hint}
        </span>
      )}
      {error && (
        <span id={errorId} role="alert" className="ml-field-error">
          {error}
        </span>
      )}
    </div>
  );
}
