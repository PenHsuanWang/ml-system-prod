/**
 * Modern Desktop-first Application Shell: Global Header, Workspace Switcher, Account Menu,
 * Collapsible Workflow-Oriented Sidebar, Breadcrumb, and Main Content Region (UX-PR02).
 *
 * Purely presentational over authoritative route contracts, capability guards, and callbacks.
 * Preserves existing feature children without remounting on sidebar/menu UI interactions.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";

import {
  canNavigateSidebarRoute,
  evaluateWorkspaceAvailability,
  type DualCapabilityState,
} from "../../app/routeGuard";
import {
  matchApplicationRoute,
  PLANNED_FEATURE_ROUTES,
  WORKSPACES,
  type BreadcrumbItem,
  type RouteMatchResult,
  type WorkspaceId,
} from "../../app/routeRegistry";
import { AppLink } from "../../app/router";
import type { SessionSnapshot } from "../auth/sessionManager";
import type { ApiFailure } from "../errors/apiFailure";
import { AccountMenu } from "./AccountMenu";
import { Breadcrumb } from "./Breadcrumb";
import { Button } from "./Button";
import { ShellIcon } from "./NavIcons";
import {
  buildSidebarNavGroups,
  resolveActiveSidebarMatch,
  WORKSPACE_HEADER_LABELS,
} from "./shellNavigation";
import { ErrorState } from "./StateViews";
import { StatusIndicator, type StatusTone } from "./StatusIndicator";

export interface AppShellProps {
  readonly activeWorkspace: WorkspaceId;
  readonly activePathname: string;
  readonly activeMatch?: RouteMatchResult;
  readonly breadcrumbs: readonly BreadcrumbItem[];
  readonly session: SessionSnapshot;
  readonly capabilities: DualCapabilityState;
  readonly restoredRoute: string | null;
  readonly sessionActionBusy?: boolean;
  readonly sessionActionError?: ApiFailure | null;
  readonly onDismissSessionError?: () => void;
  readonly onRefreshSession: () => void;
  readonly onSignOut: () => void;
  readonly children: ReactNode;
}

function workspaceStatusTone(status: string): StatusTone {
  if (status === "authorized") return "ok";
  if (status === "loading") return "info";
  if (status === "unavailable" || status === "forbidden") return "warn";
  if (status === "invalid") return "danger";
  return "neutral";
}

function workspaceCompactStatusLabel(status: string): string {
  if (status === "loading") return "Checking";
  if (status === "forbidden") return "Restricted";
  if (status === "unavailable") return "Unavailable";
  if (status === "invalid") return "Invalid";
  if (status === "empty") return "No access";
  return status;
}

export function AppShell(props: AppShellProps) {
  const {
    activeWorkspace,
    activePathname,
    activeMatch,
    breadcrumbs,
    session,
    capabilities,
    restoredRoute,
    sessionActionBusy = false,
    sessionActionError = null,
    onDismissSessionError,
    onRefreshSession,
    onSignOut,
    children,
  } = props;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [dismissedRestoredRoute, setDismissedRestoredRoute] = useState<string | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const prevPathRef = useRef<string>(activePathname);

  // Move focus to main content container on route transitions for keyboard/screen-reader users.
  useEffect(() => {
    if (prevPathRef.current !== activePathname) {
      prevPathRef.current = activePathname;
      mainRef.current?.focus();
    }
  }, [activePathname]);

  // Reset local notice dismissal whenever a new restoredRoute arrives or clears.
  useEffect(() => {
    if (restoredRoute === null) {
      setDismissedRestoredRoute(null);
    }
  }, [restoredRoute]);

  const resolvedMatch = activeMatch ?? matchApplicationRoute(activePathname);
  const activeSidebar = resolveActiveSidebarMatch(resolvedMatch);
  const workspaceAvailabilities = evaluateWorkspaceAvailability(capabilities);
  const navGroups = buildSidebarNavGroups(activeWorkspace);
  const plannedCountForWorkspace = PLANNED_FEATURE_ROUTES.filter(
    (r) => r.workspace === activeWorkspace,
  ).length;

  const restrictedItems = navGroups.flatMap((group) =>
    group.items.filter((item) => !canNavigateSidebarRoute(item.route, capabilities)),
  );

  const showRestoredNotice =
    restoredRoute !== null && dismissedRestoredRoute !== restoredRoute;

  return (
    <div className="ml-shell" data-testid="app-shell">
      <a href="#main-content" className="ml-skip-link">
        Skip to main content
      </a>

      <header className="ml-header" data-testid="app-header">
        <div className="ml-header-left">
          <button
            type="button"
            className="ml-sidebar-toggle"
            aria-expanded={!sidebarCollapsed}
            aria-controls="workspace-sidebar"
            aria-label={
              sidebarCollapsed ? "Expand navigation sidebar" : "Collapse navigation sidebar"
            }
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            data-testid="sidebar-toggle-button"
            onClick={() => setSidebarCollapsed((prev) => !prev)}
          >
            <ShellIcon name="sidebar-toggle" />
          </button>

          <AppLink to="/studio" className="ml-brand" data-testid="platform-brand">
            <span className="ml-brand-mark" aria-hidden="true">
              <ShellIcon name="brand" />
            </span>
            <span>Enterprise ML Platform</span>
          </AppLink>

          <nav aria-label="Workspaces" className="ml-workspace-nav" data-testid="workspace-switcher">
            {WORKSPACES.map((ws) => {
              const avail = workspaceAvailabilities.find((a) => a.id === ws.id);
              const isCurrent = ws.id === activeWorkspace;
              const isAccessible = avail ? avail.accessible : true;
              const status = avail?.status ?? "authorized";
              const reason = avail?.reason;
              const headerLabel = WORKSPACE_HEADER_LABELS[ws.id];

              if (!isAccessible) {
                return (
                  <span
                    key={ws.id}
                    className="ml-workspace-tab ml-workspace-tab-disabled"
                    aria-disabled="true"
                    aria-current={isCurrent ? "true" : undefined}
                    aria-label={`${headerLabel} (${ws.label}): ${workspaceCompactStatusLabel(status)}`}
                    title={reason}
                    data-testid={`workspace-tab-${ws.id}`}
                    data-workspace-status={status}
                  >
                    <span>{headerLabel}</span>
                    <StatusIndicator
                      label={workspaceCompactStatusLabel(status)}
                      tone={workspaceStatusTone(status)}
                    />
                  </span>
                );
              }

              return (
                <AppLink
                  key={ws.id}
                  to={ws.defaultPath}
                  className="ml-workspace-tab"
                  aria-current={isCurrent ? "true" : undefined}
                  title={reason}
                  data-testid={`workspace-tab-${ws.id}`}
                  data-workspace-status={status}
                >
                  <span>{headerLabel}</span>
                  {status !== "authorized" && status !== "empty" && (
                    <StatusIndicator
                      label={workspaceCompactStatusLabel(status)}
                      tone={workspaceStatusTone(status)}
                    />
                  )}
                </AppLink>
              );
            })}
          </nav>
        </div>

        <div className="ml-header-right">
          <AccountMenu
            session={session}
            activePathname={activePathname}
            busy={sessionActionBusy}
            actionError={sessionActionError}
            onRefreshSession={onRefreshSession}
            onSignOut={onSignOut}
          />
        </div>
      </header>

      <div className="ml-body">
        <aside
          id="workspace-sidebar"
          className={sidebarCollapsed ? "ml-sidebar ml-sidebar-collapsed" : "ml-sidebar"}
          aria-label="Workspace navigation"
          data-testid="app-sidebar"
          data-collapsed={sidebarCollapsed ? "true" : "false"}
        >
          <div className="ml-sidebar-scroll">
            {navGroups.map((group) => {
              const visibleItems = group.items.filter((item) =>
                canNavigateSidebarRoute(item.route, capabilities),
              );
              if (visibleItems.length === 0) {
                return null;
              }
              return (
                <div
                  key={group.name}
                  className={
                    group.secondary ? "ml-sidebar-group ml-sidebar-group-secondary" : "ml-sidebar-group"
                  }
                >
                  {!sidebarCollapsed && (
                    <h2 className="ml-sidebar-group-title">{group.name}</h2>
                  )}
                  <ul className="ml-sidebar-list">
                    {visibleItems.map((item) => {
                      const isActive = activeSidebar?.navRouteId === item.route.id;
                      const ariaCurrent = isActive
                        ? activeSidebar.isExact
                          ? "page"
                          : "location"
                        : undefined;
                      return (
                        <li key={item.route.id}>
                          <AppLink
                            to={item.route.pathPattern}
                            className={
                              isActive
                                ? "ml-sidebar-link ml-sidebar-link-active"
                                : "ml-sidebar-link"
                            }
                            aria-current={ariaCurrent}
                            aria-label={sidebarCollapsed ? item.label : undefined}
                            title={sidebarCollapsed ? item.label : undefined}
                            data-active={isActive ? "true" : undefined}
                            data-tooltip={sidebarCollapsed ? item.label : undefined}
                            data-testid={`nav-link-${item.route.id}`}
                          >
                            <span className="ml-sidebar-link-icon">
                              <ShellIcon name={item.icon} />
                            </span>
                            {!sidebarCollapsed && (
                              <span className="ml-sidebar-link-label">{item.label}</span>
                            )}
                          </AppLink>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}

            {restrictedItems.length > 0 && !sidebarCollapsed && (
              <details className="ml-sidebar-disclosure" data-testid="sidebar-restricted-disclosure">
                <summary>Restricted in this account ({restrictedItems.length})</summary>
                <ul className="ml-sidebar-list ml-sidebar-restricted-list">
                  {restrictedItems.map((item) => (
                    <li key={item.route.id}>
                      <span
                        className="ml-sidebar-muted"
                        aria-disabled="true"
                        data-testid={`nav-restricted-${item.route.id}`}
                      >
                        <ShellIcon name="lock" />
                        <span>{item.label}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}

            {plannedCountForWorkspace > 0 && !sidebarCollapsed && (
              <details className="ml-sidebar-disclosure" data-testid="sidebar-planned-note">
                <summary>Scheduled routes ({plannedCountForWorkspace})</summary>
                <p className="ml-sidebar-disclosure-note">
                  {plannedCountForWorkspace} additional resource page(s) in this workspace are
                  scheduled for future integration and are not mounted as placeholder links.
                </p>
              </details>
            )}
          </div>
        </aside>

        <main
          id="main-content"
          ref={mainRef}
          tabIndex={-1}
          className="ml-main"
          data-testid="app-main"
        >
          <Breadcrumb items={breadcrumbs} />

          {showRestoredNotice && (
            <div
              className="ml-notice ml-notice-info ml-restored-banner"
              role="status"
              data-testid="restored-route-banner"
            >
              <span>
                Returned to your previous page:{" "}
                <code data-testid="restored-route">{restoredRoute}</code>
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Dismiss returned page notice"
                data-testid="dismiss-restored-route-button"
                onClick={() => setDismissedRestoredRoute(restoredRoute)}
              >
                <ShellIcon name="close" />
                <span>Dismiss</span>
              </Button>
            </div>
          )}

          {sessionActionError && (
            <div className="ml-session-error-banner" data-testid="shell-session-error">
              <ErrorState
                title="Session Refresh Failed"
                message={sessionActionError.message}
                failure={sessionActionError}
                onRetry={onDismissSessionError}
              />
            </div>
          )}

          {children}
        </main>
      </div>
    </div>
  );
}
