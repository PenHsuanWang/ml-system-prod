/**
 * Production-oriented Application Shell: Header, Workspace Switcher, Resource Sidebar,
 * Breadcrumb, Main Content Region, and Session Identity Controls (FE04-T02).
 */

import { useEffect, useRef, type ReactNode } from "react";

import {
  canNavigateSidebarRoute,
  evaluateWorkspaceAvailability,
  type DualCapabilityState,
} from "../../app/routeGuard";
import {
  IMPLEMENTED_ROUTES,
  PLANNED_FEATURE_ROUTES,
  WORKSPACES,
  type BreadcrumbItem,
  type WorkspaceId,
} from "../../app/routeRegistry";
import { AppLink } from "../../app/router";
import type { SessionSnapshot } from "../auth/sessionManager";
import { Breadcrumb } from "./Breadcrumb";
import { Button } from "./Button";
import { StatusIndicator, type StatusTone } from "./StatusIndicator";

export interface AppShellProps {
  readonly activeWorkspace: WorkspaceId;
  readonly activePathname: string;
  readonly breadcrumbs: readonly BreadcrumbItem[];
  readonly session: SessionSnapshot;
  readonly capabilities: DualCapabilityState;
  readonly restoredRoute: string | null;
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

export function AppShell(props: AppShellProps) {
  const {
    activeWorkspace,
    activePathname,
    breadcrumbs,
    session,
    capabilities,
    restoredRoute,
    onRefreshSession,
    onSignOut,
    children,
  } = props;

  const mainRef = useRef<HTMLElement | null>(null);
  const prevPathRef = useRef<string>(activePathname);

  // Move focus to main content container on route transitions for keyboard/screen-reader users.
  useEffect(() => {
    if (prevPathRef.current !== activePathname) {
      prevPathRef.current = activePathname;
      mainRef.current?.focus();
    }
  }, [activePathname]);

  const workspaceAvailabilities = evaluateWorkspaceAvailability(capabilities);
  const sidebarRoutes = IMPLEMENTED_ROUTES.filter(
    (route) => route.workspace === activeWorkspace && route.showInSidebar,
  );
  const navGroups = Array.from(new Set(sidebarRoutes.map((r) => r.navGroup)));
  const plannedCountForWorkspace = PLANNED_FEATURE_ROUTES.filter(
    (r) => r.workspace === activeWorkspace,
  ).length;

  const principal = session.principal;

  return (
    <div className="ml-shell" data-testid="app-shell">
      <a href="#main-content" className="ml-skip-link">
        Skip to main content
      </a>

      <header className="ml-header" data-testid="app-header">
        <div className="ml-header-left">
          <AppLink to="/studio" className="ml-brand" data-testid="platform-brand">
            Enterprise ML Platform
          </AppLink>

          <nav aria-label="Workspaces" className="ml-workspace-nav" data-testid="workspace-switcher">
            {WORKSPACES.map((ws) => {
              const avail = workspaceAvailabilities.find((a) => a.id === ws.id);
              const isCurrent = ws.id === activeWorkspace;
              const isAccessible = avail ? avail.accessible : true;
              const status = avail?.status ?? "authorized";
              const reason = avail?.reason;

              if (!isAccessible) {
                return (
                  <span
                    key={ws.id}
                    className="ml-workspace-tab ml-workspace-tab-disabled"
                    aria-disabled="true"
                    aria-current={isCurrent ? "true" : undefined}
                    title={reason}
                    data-testid={`workspace-tab-${ws.id}`}
                    data-workspace-status={status}
                  >
                    <span>{ws.label}</span>
                    <StatusIndicator label={status} tone={workspaceStatusTone(status)} />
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
                  <span>{ws.label}</span>
                  {status !== "authorized" && (
                    <StatusIndicator label={status} tone={workspaceStatusTone(status)} />
                  )}
                </AppLink>
              );
            })}
          </nav>
        </div>

        <div className="ml-header-right" data-testid="header-session-controls">
          <span data-testid="session-status">
            Session: <code>{session.status}</code> (epoch <code>{session.epoch}</code>)
          </span>
          {principal && (
            <span className="ml-identity-pill" data-testid="authenticated-principal">
              <span data-testid="principal-tenant">
                <code>{principal.tenant_id}</code>
              </span>
              <span aria-hidden="true">/</span>
              <span data-testid="principal-username">
                <code>{principal.username}</code>
              </span>
            </span>
          )}
          <Button
            size="sm"
            onClick={onRefreshSession}
            data-testid="refresh-session-button"
          >
            Refresh Session
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={onSignOut}
            data-testid="sign-out-button"
          >
            Sign Out
          </Button>
        </div>
      </header>

      <div className="ml-body">
        <aside className="ml-sidebar" aria-label="Workspace navigation" data-testid="app-sidebar">
          {navGroups.map((groupName) => {
            const groupRoutes = sidebarRoutes.filter((r) => r.navGroup === groupName);
            return (
              <div key={groupName}>
                <h2 className="ml-sidebar-group-title">{groupName}</h2>
                <ul className="ml-sidebar-list">
                  {groupRoutes.map((route) => {
                    const navigable = canNavigateSidebarRoute(route, capabilities);
                    const isActive =
                      activePathname === route.pathPattern ||
                      (route.id === "studio-overview" && activePathname === "/");
                    return (
                      <li key={route.id}>
                        {navigable ? (
                          <AppLink
                            to={route.pathPattern}
                            className="ml-sidebar-link"
                            aria-current={isActive ? "page" : undefined}
                            data-testid={`nav-link-${route.id}`}
                          >
                            <span>{route.label}</span>
                          </AppLink>
                        ) : (
                          <span
                            className="ml-sidebar-muted"
                            aria-disabled="true"
                            data-testid={`nav-restricted-${route.id}`}
                          >
                            {route.label} (restricted)
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}

          {plannedCountForWorkspace > 0 && (
            <div
              style={{
                marginTop: "auto",
                paddingTop: 12,
                borderTop: "1px solid var(--ml-border-subtle)",
                fontSize: 12,
                color: "var(--ml-ink-muted)",
              }}
              data-testid="sidebar-planned-note"
            >
              {plannedCountForWorkspace} additional resource page(s) in this workspace are scheduled
              for M3 feature integration and are not mounted as placeholder links.
            </div>
          )}
        </aside>

        <main
          id="main-content"
          ref={mainRef}
          tabIndex={-1}
          className="ml-main"
          data-testid="app-main"
        >
          <Breadcrumb items={breadcrumbs} />

          {restoredRoute && (
            <div className="ml-notice ml-notice-info" role="status" style={{ fontSize: 12 }}>
              Restored route after sign-in:{" "}
              <code data-testid="restored-route">{restoredRoute}</code>
            </div>
          )}

          {children}
        </main>
      </div>
    </div>
  );
}
