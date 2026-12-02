/**
 * Minimal cross-role and operator-boundary handoff presentation card (FE05-T06 / A2-FIX Finding 06).
 *
 * Presents compact display summaries on screen while copying validated, complete, untruncated
 * immutable resource references (`buildCopyableRoleHandoffText`) to the clipboard. Never transfers
 * tokens, never infers authorization from role labels, and never implies a notification was sent.
 */

import { useState } from "react";

import { AppLink } from "../../app/router";
import { validateReturnTo } from "../auth/returnTo";
import {
  buildCopyableRoleHandoffText,
  formatResourceRefSummary,
  type ResourceRef,
} from "../workflow/contextHandoff";
import { Button } from "./Button";
import { StatusIndicator } from "./StatusIndicator";

export interface RoleHandoffCardProps {
  readonly title: string;
  readonly targetRoleLabel: string;
  readonly nextStepDescription: string;
  readonly resources: readonly ResourceRef[];
  /** Optional safe SPA route (validated against returnTo allowlist; ignored if unsafe). */
  readonly destinationUrl?: string | null | undefined;
  readonly destinationLabel?: string | undefined;
  /** True when the next step is an operator CLI boundary with no browser API (e.g. contract publication). */
  readonly operatorCliOnly?: boolean | undefined;
  readonly operatorCliHint?: string | undefined;
  readonly requestId?: string | null | undefined;
  readonly testId?: string | undefined;
}

export function RoleHandoffCard(props: RoleHandoffCardProps) {
  const {
    title,
    targetRoleLabel,
    nextStepDescription,
    resources,
    destinationUrl,
    destinationLabel = "Open Destination Route",
    operatorCliOnly = false,
    operatorCliHint,
    requestId,
    testId = "role-handoff-card",
  } = props;

  const [copied, setCopied] = useState(false);

  const safeDestination =
    !operatorCliOnly && destinationUrl
      ? validateReturnTo(destinationUrl)
      : null;

  const resourceSummaries = resources.map((ref) => formatResourceRefSummary(ref));
  const copyable = buildCopyableRoleHandoffText({
    targetRoleLabel,
    resources,
    destinationUrl: safeDestination,
    operatorCliOnly,
    requestId,
  });

  const handleCopy = () => {
    if (!copyable.valid || !copyable.text) {
      return;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(copyable.text).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1_500);
      });
    }
  };

  return (
    <section className="ml-card" data-testid={testId}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 8,
        }}
      >
        <h3 className="ml-card-title" style={{ margin: 0 }}>
          {title}
        </h3>
        <StatusIndicator
          label={operatorCliOnly ? "Operator CLI Action" : `Next Role: ${targetRoleLabel}`}
          tone={operatorCliOnly ? "warn" : "info"}
        />
      </div>

      <p style={{ margin: "0 0 8px 0", fontSize: 13 }}>{nextStepDescription}</p>

      {resourceSummaries.length > 0 && (
        <ul
          style={{ margin: "0 0 10px 0", paddingLeft: 18, fontSize: 12 }}
          data-testid={`${testId}-resources`}
        >
          {resourceSummaries.map((item) => (
            <li key={item}>
              <code>{item}</code>
            </li>
          ))}
        </ul>
      )}

      {!copyable.valid && (
        <div
          role="alert"
          className="ml-notice ml-notice-warn"
          style={{ fontSize: 12 }}
          data-testid={`${testId}-invalid-ref-notice`}
        >
          One or more resource references failed immutable identity validation; copyable handoff
          export is disabled.
        </div>
      )}

      {operatorCliOnly && (
        <div
          className="ml-notice ml-notice-warn"
          style={{ fontSize: 12 }}
          data-testid={`${testId}-operator-cli-notice`}
        >
          <strong>No browser API available for this step.</strong>{" "}
          {operatorCliHint ??
            "This operation is performed through the authorized operator CLI workflow."}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {safeDestination && (
          <AppLink
            to={safeDestination}
            className="ml-btn ml-btn-sm"
            data-testid={`${testId}-link`}
          >
            {destinationLabel}
          </AppLink>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={handleCopy}
          disabled={!copyable.valid}
          data-testid={`${testId}-copy`}
        >
          {copied ? "Copied Handoff Reference" : "Copy Sanitized Reference"}
        </Button>
      </div>

      <p
        style={{ margin: "8px 0 0 0", fontSize: 11, color: "var(--ml-ink-muted)" }}
        data-testid={`${testId}-disclaimer`}
      >
        No notification has been sent and no credentials are transferred. The receiving account must
        authenticate independently; backend authorization and resource readback remain authoritative.
      </p>
    </section>
  );
}
