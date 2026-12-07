/** Consistent Resource Detail presentation layout (FE04-T04 / UX-PR01). */

import type { ReactNode } from "react";

export interface ResourceMetadataRow {
  readonly label: string;
  readonly value: ReactNode;
  readonly testId?: string;
}

export interface ResourceDetailLayoutProps {
  readonly title: string;
  readonly summaryBanner?: ReactNode;
  readonly metadata: readonly ResourceMetadataRow[];
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
  readonly testId?: string;
}

export function ResourceDetailLayout(props: ResourceDetailLayoutProps) {
  const { title, summaryBanner, metadata, actions, children, testId } = props;
  return (
    <section className="ml-card" data-testid={testId}>
      <div className="ml-detail-header">
        <h2 className="ml-card-title" style={{ margin: 0 }}>
          {title}
        </h2>
        {actions && <div className="ml-detail-actions">{actions}</div>}
      </div>
      {summaryBanner && <div className="ml-detail-banner">{summaryBanner}</div>}
      <dl className={children ? "ml-dl ml-dl-spaced" : "ml-dl"}>
        {metadata.map((row) => (
          <div key={row.label} style={{ display: "contents" }}>
            <dt>{row.label}</dt>
            <dd data-testid={row.testId}>{row.value}</dd>
          </div>
        ))}
      </dl>
      {children}
    </section>
  );
}
