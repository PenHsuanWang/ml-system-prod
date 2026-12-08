/**
 * Shared feature-local remote waiting and cancellation presentation primitives for UX-PR04 + PR #77.
 *
 * Preserves PR #77 runtime reliability UX without duplicating timer or cancellation markup across
 * Catalogs, Schemas, Tables, and Columns:
 * - Immediate loading feedback with elapsed seconds against `CATALOG_REMOTE_TOTAL_BUDGET_MS` (130s).
 * - Extended-wait notice after 5s with truthful non-speculative wording.
 * - Explicit accessible Cancel button with guaranteed interval cleanup.
 * - Calm `Metadata Request Cancelled` state stating waiting stopped while backend execution remains
 *   bounded and the remote warehouse query may not stop immediately.
 */

import { useEffect, useState } from "react";

import { CATALOG_REMOTE_TOTAL_BUDGET_MS } from "../../shared/retry/retryPolicy";
import { Button } from "../../shared/ui";

export const EXTENDED_WAIT_THRESHOLD_SECONDS = 5;
export const CATALOG_REMOTE_BUDGET_SECONDS = Math.round(CATALOG_REMOTE_TOTAL_BUDGET_MS / 1_000);

export type RemoteCatalogTier = "catalogs" | "schemas" | "tables" | "columns";

export interface CatalogRemoteLoadingStateProps {
  readonly message: string;
  /** Changing `scopeKey` resets the elapsed waiting timer for a distinct request scope. */
  readonly scopeKey: string;
  readonly testId: string;
  readonly cancelTestId: string;
  readonly extendedWaitTestId: string;
  readonly onCancel: () => void;
  readonly compact?: boolean;
}

export function CatalogRemoteLoadingState(props: CatalogRemoteLoadingStateProps) {
  const {
    message,
    scopeKey,
    testId,
    cancelTestId,
    extendedWaitTestId,
    onCancel,
    compact = false,
  } = props;
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    setElapsedSeconds(0);
    const timer = setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [message, scopeKey]);

  return (
    <div
      role="status"
      aria-live="polite"
      className={
        compact
          ? "ml-notice ml-notice-info ml-catalog-remote-state ml-catalog-remote-state-compact"
          : "ml-notice ml-notice-info ml-catalog-remote-state"
      }
      data-testid={testId}
    >
      <div className="ml-state-row">
        <div className="ml-state-body">
          <div className="ml-state-message">{message}</div>
          <p className="ml-state-meta" data-testid={`${testId}-elapsed`}>
            Elapsed: <code>{elapsedSeconds}s</code> / <code>{CATALOG_REMOTE_BUDGET_SECONDS}s</code>{" "}
            waiting budget
          </p>
          {elapsedSeconds >= EXTENDED_WAIT_THRESHOLD_SECONDS && (
            <p className="ml-state-meta" data-testid={extendedWaitTestId}>
              The warehouse may be starting or responding slowly. This operation has a bounded
              waiting period.
            </p>
          )}
          <div className="ml-state-actions">
            <Button size="sm" variant="secondary" onClick={onCancel} data-testid={cancelTestId}>
              Cancel
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export interface CatalogCancelledStateProps {
  readonly tierLabel: "catalog" | "schema" | "table" | "column";
  readonly onRetry: () => void;
  readonly testId: string;
  readonly preservedPriorRows?: boolean;
}

export function CatalogCancelledState(props: CatalogCancelledStateProps) {
  const { tierLabel, onRetry, testId, preservedPriorRows = false } = props;
  return (
    <div
      role="status"
      aria-live="polite"
      className="ml-notice ml-notice-info ml-catalog-remote-state"
      data-testid={testId}
    >
      <div className="ml-state-row">
        <div className="ml-state-body">
          <strong className="ml-state-title">Metadata Request Cancelled</strong>
          <p className="ml-state-message">
            You stopped waiting for this {tierLabel} metadata request. Backend execution remains
            bounded, but the remote warehouse query may not stop immediately.
            {preservedPriorRows ? " Previously loaded rows remain visible." : ""}
          </p>
          <div className="ml-state-actions">
            <Button size="sm" onClick={onRetry} data-testid={`${testId}-retry`}>
              Retry
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
