/**
 * Compact accessible Account & Session Menu disclosure (UX02-T03).
 *
 * Presents authenticated username/tenant identity in the global header and moves session
 * diagnostics, Refresh Session, Diagnostics link, and Sign Out into an accessible popover
 * disclosure without reimplementing SessionManager or introducing nonfunctional settings links.
 */

import { useEffect, useId, useRef, useState } from "react";

import { AppLink } from "../../app/router";
import type { SessionSnapshot } from "../auth/sessionManager";
import type { ApiFailure } from "../errors/apiFailure";
import { Button } from "./Button";
import { ShellIcon } from "./NavIcons";
import { ErrorState } from "./StateViews";
import { StatusIndicator } from "./StatusIndicator";

export interface AccountMenuProps {
  readonly session: SessionSnapshot;
  readonly activePathname?: string;
  readonly activeFullPath?: string;
  readonly busy?: boolean;
  readonly actionError?: ApiFailure | null;
  readonly onRefreshSession: () => void;
  readonly onSignOut: () => void;
}

function deriveInitials(username: string): string {
  const cleaned = username.trim();
  if (!cleaned) {
    return "?";
  }
  const parts = cleaned.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0]!}${parts[1]![0]!}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function nodeContains(container: Node | null, target: Node | null): boolean {
  if (!container || !target) {
    return false;
  }
  if (typeof container.contains === "function") {
    return container.contains(target);
  }
  let current: Node | null = target;
  while (current !== null) {
    if (current === container) {
      return true;
    }
    current = current.parentNode;
  }
  return false;
}

export function AccountMenu(props: AccountMenuProps) {
  const {
    session,
    activePathname,
    activeFullPath,
    busy = false,
    actionError = null,
    onRefreshSession,
    onSignOut,
  } = props;

  const [open, setOpen] = useState(false);
  const panelId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const principal = session.principal;
  const username = principal?.username ?? "Authenticated";
  const tenantId = principal?.tenant_id ?? "";
  const initials = deriveInitials(username);
  const locationKey = activeFullPath ?? activePathname ?? "";

  // Close disclosure on route transitions, session epoch changes, or session status changes.
  useEffect(() => {
    setOpen(false);
  }, [locationKey, session.epoch, session.status]);

  // Handle Escape dismissal (without conflicting with active modal dialogs or stealing modal focus)
  // and outside pointer dismissal (UX02-F07).
  useEffect(() => {
    if (!open || typeof document === "undefined") {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) {
        return;
      }
      if (
        typeof document.querySelector === "function" &&
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      const activeElement = document.activeElement;
      const shouldRestoreFocus =
        activeElement === null ||
        activeElement === document.body ||
        nodeContains(containerRef.current, activeElement);
      setOpen(false);
      if (shouldRestoreFocus) {
        triggerRef.current?.focus();
      }
    };

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !nodeContains(containerRef.current, target)) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  const isSigningOut = session.status === "signing-out";
  const refreshDisabled = busy || isSigningOut || session.status !== "authenticated";
  const signOutDisabled = isSigningOut;

  return (
    <div className="ml-account-menu" ref={containerRef} data-testid="header-session-controls">
      <button
        ref={triggerRef}
        type="button"
        className="ml-account-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Account menu for ${username}${tenantId ? ` in tenant ${tenantId}` : ""}`}
        data-testid="account-menu-trigger"
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="ml-account-avatar" aria-hidden="true">
          {initials}
        </span>
        <span className="ml-account-trigger-text" data-testid="authenticated-principal">
          <span className="ml-account-username" data-testid="principal-username">
            {username}
          </span>
          {tenantId && (
            <span className="ml-account-tenant" data-testid="principal-tenant">
              {tenantId}
            </span>
          )}
        </span>
        <ShellIcon name="chevron-down" />
      </button>

      {open && (
        <div
          id={panelId}
          className="ml-account-popover"
          role="region"
          aria-label="Account and session actions"
          data-testid="account-menu-popover"
        >
          <div className="ml-account-summary">
            <div className="ml-account-summary-row">
              <strong className="ml-account-summary-name">{username}</strong>
              <StatusIndicator
                label={isSigningOut ? "Signing out" : "Authenticated"}
                tone={isSigningOut ? "info" : "ok"}
              />
            </div>
            {tenantId && (
              <div className="ml-account-summary-tenant">
                Tenant: <code>{tenantId}</code>
              </div>
            )}
          </div>

          <details className="ml-account-details" data-testid="account-session-details">
            <summary data-testid="account-session-details-toggle">Session diagnostics</summary>
            <div className="ml-account-details-body" data-testid="session-status">
              Session: <code>{session.status}</code> (epoch <code>{session.epoch}</code>)
            </div>
          </details>

          {actionError && (
            <div className="ml-account-error" data-testid="account-session-error">
              <ErrorState
                title="Session Action Failed"
                message={actionError.message}
                failure={actionError}
              />
            </div>
          )}

          <div className="ml-account-actions">
            <Button
              size="sm"
              className="ml-account-action-btn"
              onClick={onRefreshSession}
              disabled={refreshDisabled}
              data-testid="refresh-session-button"
            >
              {busy ? "Refreshing Session..." : "Refresh Session"}
            </Button>

            <AppLink
              to="/diagnostics"
              className="ml-btn ml-btn-sm ml-btn-ghost ml-account-action-btn"
              data-testid="account-diagnostics-link"
              onClick={() => setOpen(false)}
            >
              Diagnostics
            </AppLink>

            <div className="ml-account-divider" />

            <Button
              size="sm"
              variant="danger"
              className="ml-account-action-btn"
              onClick={onSignOut}
              disabled={signOutDisabled}
              data-testid="sign-out-button"
            >
              {isSigningOut ? "Signing Out..." : "Sign Out"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
