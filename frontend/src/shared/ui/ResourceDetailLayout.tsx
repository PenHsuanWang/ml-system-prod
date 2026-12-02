/** Consistent Resource Detail presentation layout (FE04-T04). */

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
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 12,
          marginBottom: 12,
          flexWrap: "wrap",
        }}
      >
        <h2 className="ml-card-title" style={{ margin: 0 }}>
          {title}
        </h2>
        {actions && <div style={{ display: "flex", gap: 8 }}>{actions}</div>}
      </div>
      {summaryBanner && <div style={{ marginBottom: 12 }}>{summaryBanner}</div>}
      <dl className="ml-dl" style={{ marginBottom: children ? 14 : 0 }}>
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
