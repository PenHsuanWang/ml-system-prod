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

export type LifecycleStageAccessMode = "authorized" | "observe-only" | "cli-only" | "reference-only";

export interface ResolvedLifecycleStage {
  readonly stage: LifecycleStageDef;
  readonly targetRoute: ImplementedRouteDef | null;
  readonly accessMode: LifecycleStageAccessMode;
  readonly linkTitle: string;
}

/**
 * Resolve a Lifecycle Guide stage against authoritative route access and verified service health.
 *
 * Owner-visible routes without mandatory `requiredCapabilities` (specifically `studio-training-jobs`)
 * are only offered as observation-only links when Management capability discovery is healthy
 * (`available` or `empty`), preventing the Train stage from appearing operationally available when
 * Management is loading, unavailable, unsupported, forbidden, or invalid.
 */
export function resolveLifecycleStagePresentation(
  stage: LifecycleStageDef,
  capabilities: DualCapabilityState,
): ResolvedLifecycleStage {
  if (stage.operatorCliOnly) {
    return {
      stage,
      targetRoute: null,
      accessMode: "cli-only",
      linkTitle: stage.description,
    };
  }
  const candidateIds = stage.candidateRouteIds;
  if (!candidateIds) {
    return {
      stage,
      targetRoute: null,
      accessMode: "reference-only",
      linkTitle: stage.description,
    };
  }
  const mgmtHealthy =
    capabilities.management.status === "available" || capabilities.management.status === "empty";

  for (const id of candidateIds) {
    const route = IMPLEMENTED_ROUTES.find((r) => r.id === id);
    if (!route) {
      continue;
    }
    const isOwnerVisibleManagementRoute =
      route.workspace === "studio" &&
      (!route.requiredCapabilities || route.requiredCapabilities.length === 0);
    if (isOwnerVisibleManagementRoute && !mgmtHealthy) {
      continue;
    }
    if (evaluateRouteAccess(route, capabilities).decision === "allow") {
      if (isOwnerVisibleManagementRoute) {
        return {
          stage,
          targetRoute: route,
          accessMode: "observe-only",
          linkTitle: "Observe owner-visible training jobs (training submission is not advertised)",
        };
      }
      return {
        stage,
        targetRoute: route,
        accessMode: "authorized",
        linkTitle: stage.description,
      };
    }
  }

  return {
    stage,
    targetRoute: null,
    accessMode: "reference-only",
    linkTitle: stage.description,
  };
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
              const resolved = resolveLifecycleStagePresentation(stage, capabilities);
              const stepClass =
                resolved.accessMode === "cli-only"
                  ? "ml-lifecycle-step ml-lifecycle-step-cli"
                  : resolved.accessMode === "authorized"
                    ? "ml-lifecycle-step ml-lifecycle-step-available"
                    : resolved.accessMode === "observe-only"
                      ? "ml-lifecycle-step ml-lifecycle-step-observe"
                      : "ml-lifecycle-step";
              return (
                <li
                  key={stage.id}
                  className={stepClass}
                  data-testid={`lifecycle-stage-${stage.id}`}
                  data-stage-access={resolved.accessMode}
                >
                  <div className="ml-lifecycle-step-top">
                    <span className="ml-lifecycle-step-num" aria-hidden="true">
                      {idx + 1}
                    </span>
                    <span className="ml-lifecycle-step-icon" aria-hidden="true">
                      <ShellIcon name={stage.icon} />
                    </span>
                    {resolved.targetRoute ? (
                      <AppLink
                        to={resolved.targetRoute.pathPattern}
                        className="ml-lifecycle-step-link"
                        title={resolved.linkTitle}
                        data-testid={`lifecycle-stage-link-${stage.id}`}
                      >
                        {stage.label}
                      </AppLink>
                    ) : (
                      <span className="ml-lifecycle-step-label" title={resolved.linkTitle}>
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
