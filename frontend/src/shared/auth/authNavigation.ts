/**
 * Session-coupled navigation state machine for post-login restoration, logout sanitization,
 * session expiry capture, and async auth-action fencing (FE-PR05 / F10).
 *
 * Isolates reactive navigation coordination from React closures so in-flight sign-in/sign-out
 * actions always resolve against the live route rather than stale pre-await render values.
 */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  type PublicServicesConfig,
} from "../../api/config";
import {
  capturePendingReturnTo,
  resolvePostLoginDestination,
  resolvePostLogoutDestination,
  type PostLoginNavigationResolution,
} from "./returnTo";
import type { SessionStatus } from "./sessionManager";

export interface AuthNavigationSnapshot {
  readonly pendingReturnTo: string | null;
  readonly restoredRoute: string | null;
}

export interface SignOutNavigationPlan {
  readonly actionSeq: number;
  readonly postLogoutPath: string;
  readonly shouldNavigate: boolean;
}

export interface AuthNavigationControllerOptions {
  readonly initialFullPath: string;
  readonly initialAuthStatus: SessionStatus;
  readonly config?: PublicServicesConfig;
  readonly origin?: string;
}

/**
 * Coordinates pending return-to targets, restored-route banners, and monotonic auth action
 * fencing across asynchronous login, logout, session expiry, and browser Back/Forward events.
 */
export class AuthNavigationController {
  readonly #config: PublicServicesConfig;
  readonly #origin: string;

  #currentFullPath: string;
  #prevAuthStatus: SessionStatus;
  #pendingReturnTo: string | null;
  #restoredRoute: string | null = null;
  #explicitLogoutPath: string | null = null;
  #logoutSourceFullPath: string | null = null;
  #logoutInProgress = false;
  #authActionSeq = 0;

  constructor(options: AuthNavigationControllerOptions) {
    this.#config = options.config ?? DEFAULT_PUBLIC_SERVICES_CONFIG;
    this.#origin = options.origin ?? globalThis.location?.origin ?? "http://localhost";
    this.#currentFullPath = options.initialFullPath;
    this.#prevAuthStatus = options.initialAuthStatus;
    this.#pendingReturnTo =
      options.initialAuthStatus === "authenticated"
        ? null
        : capturePendingReturnTo(options.initialFullPath, this.#config, this.#origin);
  }

  getSnapshot(): AuthNavigationSnapshot {
    return {
      pendingReturnTo: this.#pendingReturnTo,
      restoredRoute: this.#restoredRoute,
    };
  }

  /**
   * Synchronize live location and authentication status changes.
   *
   * Unlike stale React effect closures that ignore navigation while authenticating or
   * signing out, this tracks live location changes during in-flight auth actions so browser
   * Back/Forward never leaves an unvalidated URL active or snaps back to a superseded route.
   */
  sync(nextFullPath: string, nextAuthStatus: SessionStatus): AuthNavigationSnapshot {
    const locationChanged = nextFullPath !== this.#currentFullPath;
    const wasAuthenticated = this.#prevAuthStatus === "authenticated";

    this.#currentFullPath = nextFullPath;
    this.#prevAuthStatus = nextAuthStatus;

    if (nextAuthStatus === "authenticated") {
      if (!this.#logoutInProgress) {
        this.#explicitLogoutPath = null;
        this.#logoutSourceFullPath = null;
      }
      return this.getSnapshot();
    }

    if (nextAuthStatus === "authenticating") {
      this.#logoutInProgress = false;
      if (locationChanged) {
        if (this.#explicitLogoutPath !== null && nextFullPath !== this.#explicitLogoutPath) {
          this.#explicitLogoutPath = null;
        }
        this.#logoutSourceFullPath = null;
        this.#pendingReturnTo = capturePendingReturnTo(
          nextFullPath,
          this.#config,
          this.#origin,
        );
      }
      return this.getSnapshot();
    }

    if (nextAuthStatus === "signing-out") {
      if (nextFullPath === this.#explicitLogoutPath || nextFullPath === this.#logoutSourceFullPath) {
        return this.getSnapshot();
      }
      if (locationChanged) {
        this.#explicitLogoutPath = null;
        this.#logoutSourceFullPath = null;
        this.#logoutInProgress = false;
        this.#pendingReturnTo = capturePendingReturnTo(
          nextFullPath,
          this.#config,
          this.#origin,
        );
      }
      return this.getSnapshot();
    }

    this.#logoutInProgress = false;

    // Explicit logout intentionally lands on a sanitized static path without presenting a
    // cross-user pending returnTo banner, unless the anonymous user navigates to a new URL.
    if (this.#explicitLogoutPath !== null) {
      if (nextFullPath === this.#explicitLogoutPath) {
        this.#logoutSourceFullPath = null;
        this.#pendingReturnTo = null;
        return this.getSnapshot();
      }
      if (nextFullPath === this.#logoutSourceFullPath) {
        this.#pendingReturnTo = null;
        return this.getSnapshot();
      }
      this.#explicitLogoutPath = null;
      this.#logoutSourceFullPath = null;
    }

    // On unexpected session expiry/401 invalidation, clear the prior restoredRoute banner and
    // capture the validated current route so the user returns safely after re-signing in.
    if (wasAuthenticated) {
      this.#restoredRoute = null;
    }
    this.#pendingReturnTo = capturePendingReturnTo(nextFullPath, this.#config, this.#origin);
    return this.getSnapshot();
  }

  /** Allocate a monotonic sequence token for a new sign-in attempt. */
  beginSignIn(): number {
    this.#logoutInProgress = false;
    this.#authActionSeq += 1;
    return this.#authActionSeq;
  }

  /** Returns true only if `actionSeq` has not been superseded by a newer login or logout. */
  isCurrentAction(actionSeq: number): boolean {
    return actionSeq === this.#authActionSeq;
  }

  /**
   * Resolve post-login navigation using live route state rather than pre-await closure values.
   * Returns `null` when superseded by a newer auth action or when the session is not active.
   */
  completeSignIn(
    actionSeq: number,
    postLoginStatus: SessionStatus,
    liveFullPath?: string,
  ): PostLoginNavigationResolution | null {
    if (actionSeq !== this.#authActionSeq || postLoginStatus !== "authenticated") {
      return null;
    }

    if (liveFullPath !== undefined && liveFullPath !== this.#currentFullPath) {
      this.#currentFullPath = liveFullPath;
      if (this.#explicitLogoutPath !== null && liveFullPath !== this.#explicitLogoutPath) {
        this.#explicitLogoutPath = null;
      }
      this.#pendingReturnTo = capturePendingReturnTo(liveFullPath, this.#config, this.#origin);
    }

    const resolution = resolvePostLoginDestination(
      this.#pendingReturnTo,
      this.#currentFullPath,
      this.#config,
      this.#origin,
    );

    this.#explicitLogoutPath = null;
    this.#logoutSourceFullPath = null;
    this.#logoutInProgress = false;
    this.#restoredRoute = resolution.restoredRoute;
    this.#pendingReturnTo = null;
    if (resolution.shouldNavigate) {
      this.#currentFullPath = resolution.target;
    }

    return resolution;
  }

  /**
   * Fence any in-flight sign-in, sanitize the post-logout destination to strip account-scoped
   * query parameters and resource IDs, and clear restored/pending navigation state.
   */
  beginSignOut(currentPathname: string, currentFullPath: string): SignOutNavigationPlan {
    this.#authActionSeq += 1;
    const postLogoutPath = resolvePostLogoutDestination(currentPathname);
    const shouldNavigate = currentFullPath !== postLogoutPath;

    this.#explicitLogoutPath = postLogoutPath;
    this.#logoutSourceFullPath = shouldNavigate ? currentFullPath : null;
    this.#logoutInProgress = true;
    this.#restoredRoute = null;
    this.#pendingReturnTo = null;

    return {
      actionSeq: this.#authActionSeq,
      postLogoutPath,
      shouldNavigate,
    };
  }
}
