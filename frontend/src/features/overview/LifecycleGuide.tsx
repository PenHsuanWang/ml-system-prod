/**
 * Single collapsible 8-stage ML Lifecycle Guide (UX03-T02).
 *
 * Purely an educational workflow reference and authorized navigation aid — never a live project
 * progress tracker, completion meter, or synthetic cross-resource lineage indicator.
 * Explicitly highlights the `Operator CLI required` boundary on the Publish stage with zero
 * fake mutations or fabricated CLI commands.
 */

import { useId, useState } from "react";

import { evaluateRouteAccess, type DualCapabilityState } from "../../app/routeGuard";
import {
  IMPLEMENTED_ROUTES,
  type ImplementedRouteDef,
  type ImplementedRouteId,
} from "../../shared/navigation/routeContract";
import { AppLink } from "../../app/router";
import { ShellIcon } from "../../shared/ui/NavIcons";
import type { NavIconId } from "../../shared/ui/shellNavigation";
import { StatusIndicator } from "../../shared/ui";

interface LifecycleStageDef {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly handoffRole: string;
  readonly icon: NavIconId;
  readonly candidateRouteIds?: readonly ImplementedRouteId[];
  readonly operatorCliOnly?: boolean;
}

export const LIFECYCLE_STAGES: readonly LifecycleStageDef[] = Object.freeze([
  {
    id: "discover",
    label: "Discover",
    description: "Discover permitted data assets or approved sources",
    handoffRole: "Data Engineer / Scientist",
    icon: "database",
    candidateRouteIds: ["studio-catalog", "studio-sources"],
  },
  {
    id: "ingest",
    label: "Ingest",
    description: "Extract approved data into a published Raw Snapshot",
    handoffRole: "Data Engineer",
    icon: "ingestion",
    candidateRouteIds: ["studio-sources", "studio-ingestion-jobs", "studio-snapshots"],
  },
  {
    id: "prepare",
    label: "Prepare",
    description: "Build and inspect an immutable Dataset Version",
    handoffRole: "Data Engineer / Scientist",
    icon: "builder",
    candidateRouteIds: ["studio-builders", "studio-datasets"],
  },
  {
    id: "train",
    label: "Train",
    description: "Execute an approved training recipe against a verified Dataset Version",
    handoffRole: "Data Scientist",
    icon: "recipe",
    candidateRouteIds: ["studio-training-recipes", "studio-training-jobs"],
  },
  {
    id: "review",
    label: "Review",
    description: "Inspect evaluation evidence and record the authorized approval",
    handoffRole: "Model Reviewer",
    icon: "model",
    candidateRouteIds: ["studio-models"],
  },
  {
    id: "publish",
    label: "Publish",
    description: "Authorized operator publishes the technical contract through the CLI",
    handoffRole: "Authorized Operator",
    icon: "diagnostics",
    operatorCliOnly: true,
  },
  {
    id: "deploy",
    label: "Deploy",
    description: "Verify approved evidence and request a deployment generation",
    handoffRole: "Deployment Operator",
    icon: "deployment",
    candidateRouteIds: ["studio-deployments"],
  },
  {
    id: "predict",
    label: "Predict",
    description: "Discover an assigned endpoint and execute authorized inference",
    handoffRole: "Model Service Consumer",
    icon: "service",
    candidateRouteIds: ["portal-catalog"],
  },
]);

function resolveAuthorizedStageRoute(
  candidateIds: readonly ImplementedRouteId[] | undefined,
  capabilities: DualCapabilityState,
): ImplementedRouteDef | null {
  if (!candidateIds) {
    return null;
  }
  for (const id of candidateIds) {
    const route = IMPLEMENTED_ROUTES.find((r) => r.id === id);
    if (route && evaluateRouteAccess(route, capabilities).decision === "allow") {
      return route;
    }
  }
  return null;
}

export interface LifecycleGuideProps {
  readonly capabilities: DualCapabilityState;
}

export function LifecycleGuide(props: LifecycleGuideProps) {
  const { capabilities } = props;
  const [expanded, setExpanded] = useState(true);
  const contentId = useId();

  return (
    <section
      className={expanded ? "ml-lifecycle-guide" : "ml-lifecycle-guide ml-lifecycle-guide-collapsed"}
      aria-label="Governed ML lifecycle reference"
      data-testid="lifecycle-guide"
      data-expanded={expanded ? "true" : "false"}
    >
      <div className="ml-lifecycle-guide-header">
        <div className="ml-lifecycle-guide-heading">
          <h2 className="ml-lifecycle-guide-title">ML Lifecycle</h2>
          <span className="ml-lifecycle-guide-disclaimer" data-testid="lifecycle-guide-disclaimer">
            Workflow reference — not live completion status.
          </span>
        </div>
        <button
          type="button"
          className="ml-btn ml-btn-sm ml-btn-ghost ml-lifecycle-guide-toggle"
          aria-expanded={expanded}
          aria-controls={contentId}
          data-testid="lifecycle-guide-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span>{expanded ? "Hide guide" : "Show guide"}</span>
          <span
            className={
              expanded
                ? "ml-lifecycle-chevron ml-lifecycle-chevron-open"
                : "ml-lifecycle-chevron"
            }
            aria-hidden="true"
          >
            <ShellIcon name="chevron-down" />
          </span>
        </button>
      </div>

      {expanded && (
        <div id={contentId} className="ml-lifecycle-guide-body" data-testid="lifecycle-guide-body">
          <ol className="ml-lifecycle-steps" data-testid="lifecycle-stages-list">
            {LIFECYCLE_STAGES.map((stage, idx) => {
              const targetRoute = stage.operatorCliOnly
                ? null
                : resolveAuthorizedStageRoute(stage.candidateRouteIds, capabilities);
              const isHighlighted = targetRoute !== null;
              return (
                <li
                  key={stage.id}
                  className={
                    stage.operatorCliOnly
                      ? "ml-lifecycle-step ml-lifecycle-step-cli"
                      : isHighlighted
                        ? "ml-lifecycle-step ml-lifecycle-step-available"
                        : "ml-lifecycle-step"
                  }
                  data-testid={`lifecycle-stage-${stage.id}`}
                >
                  <div className="ml-lifecycle-step-top">
                    <span className="ml-lifecycle-step-num" aria-hidden="true">
                      {idx + 1}
                    </span>
                    <span className="ml-lifecycle-step-icon" aria-hidden="true">
                      <ShellIcon name={stage.icon} />
                    </span>
                    {targetRoute ? (
                      <AppLink
                        to={targetRoute.pathPattern}
                        className="ml-lifecycle-step-link"
                        title={stage.description}
                        data-testid={`lifecycle-stage-link-${stage.id}`}
                      >
                        {stage.label}
                      </AppLink>
                    ) : (
                      <span className="ml-lifecycle-step-label" title={stage.description}>
                        {stage.label}
                      </span>
                    )}
                  </div>
                  <div className="ml-lifecycle-step-meta">
                    <span className="ml-lifecycle-step-role">{stage.handoffRole}</span>
                    {stage.operatorCliOnly && (
                      <StatusIndicator
                        label="Operator CLI required"
                        tone="warn"
                        testId="lifecycle-publish-cli-badge"
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
