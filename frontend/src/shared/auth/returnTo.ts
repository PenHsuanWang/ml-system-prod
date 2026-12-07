/**
 * Minimal UI-route allowlist and safe same-origin returnTo validation (FE02-T04).
 *
 * Prevents open redirects, API/docs prefix confusion, login loops, path traversal,
 * double-encoded traversal, and sensitive query parameter capture.
 */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  type PublicServicesConfig,
} from "../../api/config";
import {
  matchReturnToRoute,
  RETURN_TO_STATIC_ROUTES,
} from "../navigation/routeContract";

export const DEFAULT_UI_FALLBACK_ROUTE = "/";

/**
 * Derived static UI routes eligible for ReturnTo and post-logout retention.
 * Sourced from the authoritative route contract (`shared/navigation/routeContract.ts`).
 */
export const ALLOWED_UI_ROUTES: readonly string[] = RETURN_TO_STATIC_ROUTES;

/** Allowlisted non-sensitive query parameters permitted on restored UI routes (Map avoids prototype lookups). */
const ALLOWED_QUERY_PARAMS: ReadonlyMap<string, RegExp> = new Map<string, RegExp>([
  ["deployment", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/],
  ["generation", /^[1-9][0-9]{0,15}$/],
  ["section", /^(?:overview|session|capabilities|resources|prediction|training)$/],
  ["tab", /^(?:management|prediction|overview|contract|integration)$/],
  ["endpoint", /^[a-z][a-z0-9-]{0,63}$/],
  ["job", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/],
  ["dataset", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/],
  ["binding", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/],
  ["source", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/],
  ["version", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/],
  ["snapshot", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/],
  ["connection", /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/],
]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_SEPARATOR_OR_PERCENT_LOOP = /%(?:2f|5c|25)/i;

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Validate a candidate UI returnTo destination.
 * Returns the sanitized, allowlisted path (+ allowlisted query parameters) or `null` if unsafe.
 */
export function validateReturnTo(
  candidate: unknown,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string | null {
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > 512) {
    return null;
  }
  if (candidate.trim() !== candidate || CONTROL_CHARS.test(candidate)) {
    return null;
  }
  if (candidate.includes("#") || candidate.includes("\\")) {
    return null;
  }
  if (candidate.startsWith("//") || !candidate.startsWith("/") || SCHEME_PREFIX.test(candidate)) {
    return null;
  }

  const queryIndex = candidate.indexOf("?");
  const rawPath = queryIndex === -1 ? candidate : candidate.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? "" : candidate.slice(queryIndex + 1);

  if (
    rawPath.includes("@") ||
    rawPath.includes("//") ||
    ENCODED_SEPARATOR_OR_PERCENT_LOOP.test(rawPath)
  ) {
    return null;
  }

  if (rawPath.split("/").some((segment) => segment === "." || segment === "..")) {
    return null;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (
    decodedPath.includes("\\") ||
    decodedPath.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return null;
  }

  // Reject API prefixes, docs paths, assets, and login routes as UI navigation destinations.
  if (
    matchesPrefix(decodedPath, config.management.prefix) ||
    matchesPrefix(decodedPath, config.prediction.prefix) ||
    matchesPrefix(decodedPath, "/api") ||
    matchesPrefix(decodedPath, "/assets") ||
    matchesPrefix(decodedPath, "/login")
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate, origin);
  } catch {
    return null;
  }
  const expectedOrigin = new URL(origin).origin;
  if (
    parsed.origin !== expectedOrigin ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== rawPath
  ) {
    return null;
  }

  const matchedRoute = matchReturnToRoute(parsed.pathname);
  if (matchedRoute === null) {
    return null;
  }

  if (!rawQuery) {
    return parsed.pathname;
  }

  if (parsed.searchParams.has("deployment") || parsed.searchParams.has("generation")) {
    if (
      (matchedRoute.id !== "portal-endpoint-detail" &&
        matchedRoute.id !== "portal-endpoint-playground") ||
      parsed.searchParams.getAll("deployment").length !== 1 ||
      parsed.searchParams.getAll("generation").length !== 1 ||
      !Number.isSafeInteger(Number(parsed.searchParams.get("generation")))
    ) {
      return null;
    }
  }

  // Validate every query parameter strictly against the non-sensitive allowlist (own entries only).
  const sanitizedParams = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    const pattern = ALLOWED_QUERY_PARAMS.get(key);
    if (!pattern || !pattern.test(value)) {
      return null;
    }
    sanitizedParams.append(key, value);
  }
  const serialized = sanitizedParams.toString();
  return serialized ? `${parsed.pathname}?${serialized}` : parsed.pathname;
}

/** Resolve a safe UI destination, always falling back to `/` when invalid or unsupported. */
export function resolveSafeReturnTo(
  candidate: unknown,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  return validateReturnTo(candidate, config, origin) ?? DEFAULT_UI_FALLBACK_ROUTE;
}

/**
 * Capture a validated non-default returnTo destination for an unauthenticated entry or session
 * expiry. Returns `null` for the default `/` route or any rejected/unsafe URL.
 */
export function capturePendingReturnTo(
  candidate: unknown,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string | null {
  const validated = validateReturnTo(candidate, config, origin);
  return validated && validated !== DEFAULT_UI_FALLBACK_ROUTE ? validated : null;
}

export interface PostLoginNavigationResolution {
  readonly target: string;
  readonly shouldNavigate: boolean;
  readonly restoredRoute: string | null;
  readonly replacedUnsafeLocation: boolean;
}

/**
 * Enforce post-login destination validation unconditionally on every successful sign-in.
 *
 * - Preserves validated implemented deep links (including valid pending returnTo targets).
 * - Replaces any rejected, unsafe, unsupported, or unallowlisted active URL (including
 *   invalid query strings) with `DEFAULT_UI_FALLBACK_ROUTE` (`/`).
 */
export function resolvePostLoginDestination(
  pendingReturnTo: string | null,
  currentFullPath: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): PostLoginNavigationResolution {
  const validatedPending =
    pendingReturnTo !== null ? validateReturnTo(pendingReturnTo, config, origin) : null;
  if (validatedPending !== null) {
    return {
      target: validatedPending,
      shouldNavigate: true,
      restoredRoute: validatedPending,
      replacedUnsafeLocation: false,
    };
  }

  const validatedCurrent = validateReturnTo(currentFullPath, config, origin);
  if (validatedCurrent !== null) {
    return {
      target: validatedCurrent,
      shouldNavigate: currentFullPath !== validatedCurrent,
      restoredRoute: null,
      replacedUnsafeLocation: false,
    };
  }

  return {
    target: DEFAULT_UI_FALLBACK_ROUTE,
    shouldNavigate: true,
    restoredRoute: null,
    replacedUnsafeLocation: true,
  };
}

/**
 * Sanitize the active browser location after an explicit user logout so resource-scoped
 * query parameters or parameterized resource IDs from the signed-out account never linger
 * for a subsequent user while keeping static workspace entry points (e.g. `/spike`) intact.
 */
export function resolvePostLogoutDestination(currentPathname: string): string {
  if (ALLOWED_UI_ROUTES.includes(currentPathname)) {
    return currentPathname;
  }
  return DEFAULT_UI_FALLBACK_ROUTE;
}
