/**
 * Modern Desktop-first Application Shell: Global Header, Workspace Switcher, Account Menu,
 * Collapsible Workflow-Oriented Sidebar, Breadcrumb, and Main Content Region (UX-PR02).
 *
 * Purely presentational over authoritative route contracts, capability guards, and callbacks.
 * Preserves existing feature children without remounting on sidebar/menu UI interactions.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import {
  evaluateRouteAccess,
  evaluateWorkspaceAvailability,
  type DualCapabilityState,
  type RouteAccessDecision,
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
import { hasCapabilityGrant } from "../capabilities/capabilities";
import type { ApiFailure } from "../errors/apiFailure";
import { AccountMenu } from "./AccountMenu";
import { Breadcrumb } from "./Breadcrumb";
import { Button } from "./Button";
import { ShellIcon, type ShellControlIconId } from "./NavIcons";
import {
  buildSidebarNavGroups,
  resolveActiveSidebarMatch,
  WORKSPACE_HEADER_LABELS,
  type SidebarNavItem,
} from "./shellNavigation";
import { ErrorState } from "./StateViews";
import { StatusIndicator, type StatusTone } from "./StatusIndicator";

export interface AppShellProps {
  readonly activeWorkspace: WorkspaceId;
  readonly activePathname: string;
  readonly activeFullPath?: string;
  readonly activeMatch?: RouteMatchResult;
  readonly breadcrumbs: readonly BreadcrumbItem[];
  readonly session: SessionSnapshot;
  readonly capabilities: DualCapabilityState;
  readonly restoredRoute: string | null;
  readonly restoredRouteEventId?: number;
  readonly sessionActionBusy?: boolean;
  readonly sessionActionError?: ApiFailure | null;
  readonly onDismissSessionError?: () => void;
  readonly onRefreshSession: () => void;
  readonly onSignOut: () => void;
  readonly children: ReactNode;
}

interface SidebarAccessClassification {
  readonly decision: Exclude<RouteAccessDecision["decision"], "allow">;
  readonly label: string;
  readonly tone: StatusTone;
  readonly reason: string;
  readonly icon: ShellControlIconId;
}

interface FloatingTooltipState {
  readonly label: string;
  readonly top: number;
  readonly left: number;
}

function classifySidebarAccess(
  item: SidebarNavItem,
  capabilities: DualCapabilityState,
  permissions: readonly string[],
): SidebarAccessClassification | null {
  const access = evaluateRouteAccess(item.route, capabilities);
  if (access.decision === "allow") {
    return null;
  }
  if (access.decision === "loading") {
    const serviceLabel =
      access.service === "management" ? "Management API" : "Prediction Gateway";
    return {
      decision: "loading",
      label: "Checking access",
      tone: "info",
      reason: `Checking ${serviceLabel} capability discovery.`,
      icon: "status",
    };
  }
  if (access.decision === "unavailable") {
    return {
      decision: "unavailable",
      label: "Unavailable",
      tone: "warn",
      reason: access.reason,
      icon: "diagnostics",
    };
  }
  if (access.decision === "invalid") {
    return {
      decision: "invalid",
      label: "Invalid capability response",
      tone: "danger",
      reason: access.reason,
      icon: "diagnostics",
    };
  }
  // Preserve existing optional Catalog contract distinction (B2-V04): when Management capabilities
  // succeeded without advertising `catalog` for an account that holds the Identity grant, do not
  // label Catalog as account-restricted or disabled.
  if (
    item.route.id === "studio-catalog" &&
    capabilities.management.status === "available" &&
    hasCapabilityGrant("catalog", permissions)
  ) {
    return {
      decision: "unavailable",
      label: "Unavailable",
      tone: "warn",
      reason:
        "Optional Data Catalog capability was not advertised by Management discovery; backend verification determines whether the optional profile is mounted.",
      icon: "diagnostics",
    };
  }
  return {
    decision: "forbidden",
    label: "Restricted",
    tone: "warn",
    reason: access.reason,
    icon: "lock",
  };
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
    activeFullPath,
    activeMatch,
    breadcrumbs,
    session,
    capabilities,
    restoredRoute,
    restoredRouteEventId = 0,
    sessionActionBusy = false,
    sessionActionError = null,
    onDismissSessionError,
    onRefreshSession,
    onSignOut,
    children,
  } = props;

  const currentFullPath = activeFullPath ?? activePathname;
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [unavailableDisclosureOpen, setUnavailableDisclosureOpen] = useState(false);
  const [endedRestorationKey, setEndedRestorationKey] = useState<string | null>(null);
  const [measuredHeaderHeight, setMeasuredHeaderHeight] = useState<number | null>(null);
  const [floatingTooltip, setFloatingTooltip] = useState<FloatingTooltipState | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const prevPathRef = useRef<string>(activePathname);

  // Move focus to main content container on route transitions for keyboard/screen-reader users.
  useEffect(() => {
    if (prevPathRef.current !== activePathname) {
      prevPathRef.current = activePathname;
      mainRef.current?.focus();
    }
  }, [activePathname]);

  // Keep sticky sidebar and Account Menu offset synchronized with actual wrapped header height (UX02-F05).
  useEffect(() => {
    const headerEl = headerRef.current;
    if (
      !headerEl ||
      typeof window === "undefined" ||
      typeof headerEl.getBoundingClientRect !== "function"
    ) {
      return;
    }
    const updateHeight = () => {
      const next = Math.ceil(headerEl.getBoundingClientRect().height);
      if (next > 0) {
        setMeasuredHeaderHeight((prev) => (prev === next ? prev : next));
      }
    };
    updateHeight();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(updateHeight);
      observer.observe(headerEl);
      return () => observer.disconnect();
    }
    if (typeof window.addEventListener === "function") {
      window.addEventListener("resize", updateHeight);
      return () => window.removeEventListener("resize", updateHeight);
    }
    return undefined;
  }, []);

  // Clear collapsed floating tooltip whenever sidebar expands.
  useEffect(() => {
    if (!sidebarCollapsed) {
      setFloatingTooltip(null);
    }
  }, [sidebarCollapsed]);

  const showCollapsedTooltip = useCallback(
    (label: string, target: HTMLElement) => {
      if (!sidebarCollapsed || typeof target.getBoundingClientRect !== "function") {
        return;
      }
      const rect = target.getBoundingClientRect();
      setFloatingTooltip({
        label,
        top: rect.top + rect.height / 2,
        left: rect.right + 10,
      });
    },
    [sidebarCollapsed],
  );

  const hideCollapsedTooltip = useCallback(() => {
    setFloatingTooltip(null);
  }, []);

  // Restored-route notice lifecycle (UX02-F04): scoped by session epoch + event ID + route.
  // Ends permanently on explicit dismissal or when navigating away from the restored destination.
  const restorationKey =
    restoredRoute === null
      ? null
      : `${session.epoch}:${restoredRouteEventId}:${restoredRoute}`;

  useEffect(() => {
    if (restorationKey !== null && currentFullPath !== restoredRoute) {
      setEndedRestorationKey(restorationKey);
    }
  }, [restorationKey, currentFullPath, restoredRoute]);

  const showRestoredNotice =
    restorationKey !== null &&
    endedRestorationKey !== restorationKey &&
    currentFullPath === restoredRoute;

  const resolvedMatch = activeMatch ?? matchApplicationRoute(activePathname);
  const activeSidebar = resolveActiveSidebarMatch(resolvedMatch);
  const workspaceAvailabilities = evaluateWorkspaceAvailability(capabilities);
  const navGroups = buildSidebarNavGroups(activeWorkspace);
  const plannedCountForWorkspace = PLANNED_FEATURE_ROUTES.filter(
    (r) => r.workspace === activeWorkspace,
  ).length;
  const principalPermissions = session.principal?.permissions ?? [];

  const classifiedGroups = navGroups.map((group) => {
    const enabledItems: SidebarNavItem[] = [];
    const unavailableEntries: {
      readonly item: SidebarNavItem;
      readonly classification: SidebarAccessClassification;
    }[] = [];
    for (const item of group.items) {
      const classification = classifySidebarAccess(item, capabilities, principalPermissions);
      if (classification === null) {
        enabledItems.push(item);
      } else {
        unavailableEntries.push({ item, classification });
      }
    }
    return { group, enabledItems, unavailableEntries };
  });

  const unavailableEntries = classifiedGroups.flatMap((g) => g.unavailableEntries);
  const allUnavailableAreLoading =
    unavailableEntries.length > 0 &&
    unavailableEntries.every((entry) => entry.classification.decision === "loading");
  const unavailableSummaryLabel = allUnavailableAreLoading
    ? `Checking access (${unavailableEntries.length})`
    : `Unavailable navigation (${unavailableEntries.length})`;
  const distinctStatusLabels = Array.from(
    new Set(unavailableEntries.map((entry) => entry.classification.label)),
  );
  const collapsedUnavailableTooltip =
    unavailableEntries.length > 0
      ? `${unavailableSummaryLabel}: ${distinctStatusLabels.join(", ")}`
      : "";
  const collapsedUnavailableAriaLabel =
    unavailableEntries.length > 0
      ? `${unavailableSummaryLabel}: ${distinctStatusLabels.join(", ")}. ${unavailableEntries[0]!.classification.reason} Activate to expand sidebar and inspect details.`
      : "";

  const canRetrySessionRefresh =
    sessionActionError !== null &&
    session.status === "authenticated" &&
    sessionActionError.status !== 401 &&
    sessionActionError.retryable !== false;

  const shellStyle: CSSProperties | undefined =
    measuredHeaderHeight !== null
      ? ({ "--ml-header-actual-height": `${measuredHeaderHeight}px` } as CSSProperties)
      : undefined;

  return (
    <div className="ml-shell" style={shellStyle} data-testid="app-shell">
      <a href="#main-content" className="ml-skip-link">
        Skip to main content
      </a>

      <header ref={headerRef} className="ml-header" data-testid="app-header">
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
            activeFullPath={currentFullPath}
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
          <div className="ml-sidebar-scroll" onScroll={hideCollapsedTooltip}>
            {classifiedGroups.map(({ group, enabledItems }) => {
              if (enabledItems.length === 0) {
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
                    {enabledItems.map((item) => {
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
                            onMouseEnter={(e) => showCollapsedTooltip(item.label, e.currentTarget)}
                            onMouseLeave={hideCollapsedTooltip}
                            onFocus={(e) => showCollapsedTooltip(item.label, e.currentTarget)}
                            onBlur={hideCollapsedTooltip}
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

            {unavailableEntries.length > 0 && sidebarCollapsed && (
              <div className="ml-sidebar-group ml-sidebar-group-secondary">
                <button
                  type="button"
                  className="ml-sidebar-collapsed-status"
                  aria-label={collapsedUnavailableAriaLabel}
                  title={collapsedUnavailableAriaLabel}
                  data-tooltip={collapsedUnavailableTooltip}
                  data-testid="sidebar-collapsed-unavailable-trigger"
                  onMouseEnter={(e) =>
                    showCollapsedTooltip(collapsedUnavailableTooltip, e.currentTarget)
                  }
                  onMouseLeave={hideCollapsedTooltip}
                  onFocus={(e) =>
                    showCollapsedTooltip(collapsedUnavailableTooltip, e.currentTarget)
                  }
                  onBlur={hideCollapsedTooltip}
                  onClick={() => {
                    setFloatingTooltip(null);
                    setSidebarCollapsed(false);
                    setUnavailableDisclosureOpen(true);
                  }}
                >
                  <ShellIcon
                    name={unavailableEntries[0]!.classification.icon}
                  />
                  <span className="ml-sidebar-collapsed-count" aria-hidden="true">
                    {unavailableEntries.length}
                  </span>
                </button>
              </div>
            )}

            {unavailableEntries.length > 0 && !sidebarCollapsed && (
              <details
                className="ml-sidebar-disclosure"
                open={unavailableDisclosureOpen}
                onToggle={(e) => setUnavailableDisclosureOpen(e.currentTarget.open)}
                data-testid="sidebar-unavailable-disclosure"
              >
                <summary data-testid="sidebar-unavailable-summary">
                  {unavailableSummaryLabel}
                </summary>
                <ul className="ml-sidebar-list ml-sidebar-unavailable-list">
                  {unavailableEntries.map(({ item, classification }) => (
                    <li key={item.route.id} className="ml-sidebar-unavailable-item">
                      <span
                        className="ml-sidebar-muted"
                        aria-disabled="true"
                        title={classification.reason}
                        data-access-decision={classification.decision}
                        data-testid={`nav-unavailable-${item.route.id}`}
                      >
                        <span className="ml-sidebar-muted-head">
                          <ShellIcon name={classification.icon} />
                          <span className="ml-sidebar-muted-label">{item.label}</span>
                        </span>
                        <StatusIndicator
                          label={classification.label}
                          tone={classification.tone}
                        />
                        <span className="ml-sidebar-muted-reason">{classification.reason}</span>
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

        {sidebarCollapsed && floatingTooltip && (
          <div
            role="tooltip"
            className="ml-sidebar-floating-tooltip"
            style={{ top: `${floatingTooltip.top}px`, left: `${floatingTooltip.left}px` }}
            data-testid="sidebar-floating-tooltip"
          >
            {floatingTooltip.label}
          </div>
        )}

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
                onClick={() => setEndedRestorationKey(restorationKey)}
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
                onRetry={canRetrySessionRefresh ? onRefreshSession : undefined}
                retryDisabled={sessionActionBusy}
                retryLabel={sessionActionBusy ? "Retrying..." : "Retry"}
                onDismiss={onDismissSessionError}
                testId="shell-session-error-state"
              />
            </div>
          )}

          {children}
        </main>
      </div>
    </div>
  );
}
