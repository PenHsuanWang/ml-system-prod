/** Consistent Page Header primitive (FE04-T04). */

import type { ReactNode } from "react";

export interface PageHeaderProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly workspaceLabel?: string;
  readonly actions?: ReactNode;
}

export function PageHeader(props: PageHeaderProps) {
  const { title, subtitle, workspaceLabel, actions } = props;
  return (
    <header className="ml-page-header" data-testid="page-header">
      <div>
        {workspaceLabel && (
          <div
            style={{
              fontSize: 11,
              fontWeight: 600,
              textTransform: "uppercase",
              letterSpacing: "0.05em",
              color: "var(--ml-ink-muted)",
              marginBottom: 4,
            }}
          >
            {workspaceLabel}
          </div>
        )}
        <h1 className="ml-page-title">{title}</h1>
        {subtitle && <p className="ml-page-subtitle">{subtitle}</p>}
      </div>
      {actions && <div style={{ display: "flex", gap: 8, alignItems: "center" }}>{actions}</div>}
    </header>
  );
}
