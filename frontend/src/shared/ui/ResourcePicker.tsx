/**
 * Minimal controlled Resource Picker built over existing ResourceTable and shared state
 * primitives (FE05-T04).
 *
 * - Consumes authorized resource discovery supplied by the feature page.
 * - Preserves pagination footer controls even when a filtered or later page returns zero items.
 * - Displays domain-supplied eligibility without inferring eligibility from display labels.
 * - Never auto-selects "latest" or silently replaces a pinned immutable version.
 */

import type { ReactNode } from "react";

import type { ApiFailure } from "../errors/apiFailure";
import { Button } from "./Button";
import { ResourceTable, type ResourceTableColumn } from "./ResourceTable";
import { ErrorState, ForbiddenState, LoadingState, UnavailableState } from "./StateViews";
import { StatusIndicator, type StatusTone } from "./StatusIndicator";

export interface ResourceEligibility {
  readonly eligible: boolean;
  readonly label: string;
  readonly reason?: string | undefined;
  readonly tone?: StatusTone | undefined;
}

export type ResourcePickerLoadStatus =
  | "loading"
  | "authorized"
  | "empty"
  | "forbidden"
  | "unavailable"
  | "error";

export interface ResourcePickerProps<T> {
  readonly title: string;
  readonly caption: string;
  readonly status: ResourcePickerLoadStatus;
  readonly items: readonly T[];
  readonly getKey: (item: T) => string;
  readonly columns: readonly ResourceTableColumn<T>[];
  readonly selectedKeys: readonly string[];
  readonly selectionMode?: "single" | "multiple" | undefined;
  readonly onSelect: (item: T) => void;
  readonly onClearSelection?: (() => void) | undefined;
  /** Optional explicit domain-supplied eligibility predicate (never inferred from display labels). */
  readonly getEligibility?: ((item: T) => ResourceEligibility) | undefined;
  readonly selectedSummary?: ReactNode | undefined;
  readonly failure?: ApiFailure | null | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly emptyTitle?: string | undefined;
  readonly emptyDescription?: string | undefined;
  readonly paginationFooter?: ReactNode | undefined;
  readonly testId?: string | undefined;
}

export function ResourcePicker<T>(props: ResourcePickerProps<T>) {
  const {
    title,
    caption,
    status,
    items,
    getKey,
    columns,
    selectedKeys,
    selectionMode = "single",
    onSelect,
    onClearSelection,
    getEligibility,
    selectedSummary,
    failure,
    onRetry,
    emptyTitle = "No resources returned on this page",
    emptyDescription,
    paginationFooter,
    testId = "resource-picker",
  } = props;

  const selectedSet = new Set(selectedKeys);

  const pickerColumns: ResourceTableColumn<T>[] = [
    ...columns,
    ...(getEligibility
      ? [
          {
            key: "__eligibility",
            header: "Eligibility",
            render: (row: T) => {
              const info = getEligibility(row);
              return (
                <span title={info.reason}>
                  <StatusIndicator
                    label={info.label}
                    tone={info.tone ?? (info.eligible ? "ok" : "warn")}
                  />
                </span>
              );
            },
          },
        ]
      : []),
    {
      key: "__select",
      header: "Select",
      render: (row: T) => {
        const key = getKey(row);
        const isSelected = selectedSet.has(key);
        const eligibility = getEligibility ? getEligibility(row) : null;
        const disabled = eligibility !== null && !eligibility.eligible && !isSelected;
        return (
          <Button
            size="sm"
            variant={isSelected ? "primary" : "secondary"}
            disabled={disabled}
            aria-pressed={isSelected}
            data-testid={`${testId}-select-${key}`}
            onClick={() => onSelect(row)}
          >
            {isSelected
              ? selectionMode === "multiple"
                ? "Selected"
                : "Selected"
              : "Select"}
          </Button>
        );
      },
    },
  ];

  return (
    <section className="ml-card" data-testid={testId}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 10,
        }}
      >
        <h3 className="ml-card-title" style={{ margin: 0 }}>
          {title}
        </h3>
        {selectedKeys.length > 0 && onClearSelection && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onClearSelection}
            data-testid={`${testId}-clear`}
          >
            Clear Selection
          </Button>
        )}
      </div>

      {selectedSummary && (
        <div
          className="ml-notice ml-notice-info"
          style={{ fontSize: 12, marginBottom: 10 }}
          data-testid={`${testId}-selected-summary`}
        >
          {selectedSummary}
        </div>
      )}

      {status === "loading" && (
        <LoadingState message={`Loading ${caption.toLowerCase()}...`} testId={`${testId}-loading`} />
      )}

      {status === "forbidden" && (
        <ForbiddenState
          title="Resource Access Restricted"
          message={failure?.message ?? "This account is not authorized to discover these resources."}
          failure={failure}
          testId={`${testId}-forbidden`}
        />
      )}

      {status === "unavailable" && (
        <UnavailableState
          title="Resource Discovery Unavailable"
          message={failure?.message ?? "Backing service is temporarily unavailable."}
          failure={failure}
          onRetry={onRetry}
          testId={`${testId}-unavailable`}
        />
      )}

      {status === "error" && (
        <ErrorState
          title="Resource Discovery Error"
          message={failure?.message ?? "Failed to retrieve authorized resources."}
          failure={failure}
          onRetry={onRetry}
          testId={`${testId}-error`}
        />
      )}

      {(status === "authorized" || status === "empty") && (
        <ResourceTable
          caption={caption}
          testId={`${testId}-table`}
          rows={items}
          getRowKey={getKey}
          columns={pickerColumns}
          emptyTitle={emptyTitle}
          {...(emptyDescription ? { emptyDescription } : {})}
          {...(paginationFooter ? { footer: paginationFooter } : {})}
        />
      )}
    </section>
  );
}
