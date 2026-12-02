/**
 * Accessible Resource Table presentation component (FE04-T04).
 *
 * Pagination-contract agnostic: callers supply their own pagination footer controls matching
 * the endpoint's actual contract (MetadataPage, filtered offset, legacy SourcePage, or Gateway cursor).
 */

import type { ReactNode } from "react";

import { EmptyState, LoadingState } from "./StateViews";

export interface ResourceTableColumn<T> {
  readonly key: string;
  readonly header: string;
  readonly render: (row: T) => ReactNode;
}

export interface ResourceTableProps<T> {
  readonly caption: string;
  readonly columns: readonly ResourceTableColumn<T>[];
  readonly rows: readonly T[];
  readonly getRowKey: (row: T) => string;
  readonly loading?: boolean;
  readonly emptyTitle?: string;
  readonly emptyDescription?: string;
  readonly footer?: ReactNode;
  readonly testId?: string;
}

export function ResourceTable<T>(props: ResourceTableProps<T>) {
  const {
    caption,
    columns,
    rows,
    getRowKey,
    loading = false,
    emptyTitle = "No items returned",
    emptyDescription,
    footer,
    testId,
  } = props;

  if (loading && rows.length === 0) {
    return <LoadingState message={`Loading ${caption.toLowerCase()}...`} />;
  }

  if (rows.length === 0) {
    return (
      <div className="ml-table-wrap" data-testid={testId}>
        <EmptyState
          title={emptyTitle}
          {...(emptyDescription ? { description: emptyDescription } : {})}
        />
        {footer && (
          <div
            data-testid={testId ? `${testId}-footer` : "resource-table-footer"}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              paddingTop: 10,
              fontSize: 12,
              color: "var(--ml-ink-secondary)",
            }}
          >
            {footer}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="ml-table-wrap" data-testid={testId}>
      <table className="ml-table">
        <caption
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: "hidden",
            clip: "rect(0,0,0,0)",
            whiteSpace: "nowrap",
            border: 0,
          }}
        >
          {caption}
        </caption>
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} scope="col">
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={getRowKey(row)}>
              {columns.map((col) => (
                <td key={col.key}>{col.render(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {footer && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: 10,
            fontSize: 12,
            color: "var(--ml-ink-secondary)",
          }}
        >
          {footer}
        </div>
      )}
    </div>
  );
}
