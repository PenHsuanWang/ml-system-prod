/** Consistent Page Header primitive (FE04-T04 / UX-PR01). */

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
      <div className="ml-page-header-copy">
        {workspaceLabel && <div className="ml-page-eyebrow">{workspaceLabel}</div>}
        <h1 className="ml-page-title">{title}</h1>
        {subtitle && <p className="ml-page-subtitle">{subtitle}</p>}
      </div>
      {actions && <div className="ml-page-actions">{actions}</div>}
    </header>
  );
}
