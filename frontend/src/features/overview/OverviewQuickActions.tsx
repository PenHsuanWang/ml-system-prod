/**
 * Capability-aware Quick Actions row for Lifecycle Home (UX03-T03 & UX03-T04).
 *
 * Navigation-only entry points resolved strictly from `IMPLEMENTED_ROUTES` and live
 * `evaluateRouteAccess()` decisions. Never renders disabled placeholder cards, never fabricates
 * unauthorized tasks, and never submits backend mutations.
 */

import type { DualCapabilityState } from "../../app/routeGuard";
import { AppLink } from "../../app/router";
import { LoadingState } from "../../shared/ui";
import { ShellIcon } from "../../shared/ui/NavIcons";
import { selectOverviewQuickActions } from "./overviewActions";

export interface OverviewQuickActionsProps {
  readonly capabilities: DualCapabilityState;
  readonly permissions: readonly string[];
}

export function OverviewQuickActions(props: OverviewQuickActionsProps) {
  const { capabilities, permissions } = props;
  const selection = selectOverviewQuickActions(capabilities, permissions);

  return (
    <section
      className="ml-quick-actions"
      aria-label="Quick actions"
      data-testid="overview-quick-actions"
    >
      <div className="ml-quick-actions-header">
        <h2 className="ml-home-section-title">Quick actions</h2>
        {selection.contextualNotice && (
          <p className="ml-quick-actions-notice" role="status" data-testid="quick-actions-notice">
            {selection.contextualNotice}
          </p>
        )}
      </div>

      {selection.loading ? (
        <LoadingState
          message="Checking authorized workspace actions..."
          testId="quick-actions-loading"
        />
      ) : (
        <div
          className="ml-quick-actions-grid"
          data-action-count={selection.actions.length}
          data-testid="quick-actions-grid"
        >
          {selection.actions.map((action) => (
            <AppLink
              key={action.id}
              to={action.to}
              className="ml-quick-action-card"
              data-testid={`quick-action-${action.id}`}
              data-route-id={action.routeId}
            >
              <span className="ml-quick-action-icon" aria-hidden="true">
                <ShellIcon name={action.icon} />
              </span>
              <span className="ml-quick-action-copy">
                <span className="ml-quick-action-title">{action.title}</span>
                <span className="ml-quick-action-desc">{action.description}</span>
              </span>
            </AppLink>
          ))}
        </div>
      )}
    </section>
  );
}
