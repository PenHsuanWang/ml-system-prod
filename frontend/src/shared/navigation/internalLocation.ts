/**
 * Pure internal SPA location parsing and canonicalization utility.
 *
 * Separated from React Router components (`app/router.tsx`) so shared workflow and
 * navigation utilities can validate internal targets without depending on application assembly.
 */

import { normalizeRoutePath } from "./routeContract";

export interface RouterLocation {
  readonly pathname: string;
  readonly search: string;
  readonly fullPath: string;
}

export interface ParsedInternalLocation {
  readonly location: RouterLocation;
  readonly rejected: boolean;
}

export const ROOT_LOCATION: RouterLocation = Object.freeze({
  pathname: "/",
  search: "",
  fullPath: "/",
});

const FORBIDDEN_INTERNAL_PREFIXES = ["/mgmt", "/gateway", "/api", "/assets"] as const;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_SEPARATOR_OR_PERCENT_LOOP = /%(?:2f|5c|25)/i;

function hasForbiddenInternalPrefix(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  for (const prefix of FORBIDDEN_INTERNAL_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function hasDotSegment(pathname: string): boolean {
  return pathname.split("/").some((segment) => segment === "." || segment === "..");
}

/**
 * Validate and canonicalize an internal SPA route target consistently against browser URL
 * normalization. Rejects traversal, duplicate separators, encoded separators/double-encoding,
 * fragments, control characters, cross-origin URLs, normalization drift, and reverse-proxied
 * API/asset prefixes (`/mgmt`, `/gateway`, `/api`, `/assets`).
 */
export function parseInternalLocation(
  raw: string,
  origin: string = typeof window !== "undefined" ? window.location.origin : "http://localhost",
): ParsedInternalLocation {
  if (typeof raw !== "string" || raw.length === 0) {
    return { location: ROOT_LOCATION, rejected: true };
  }
  if (raw.trim() !== raw || CONTROL_CHARS.test(raw)) {
    return { location: ROOT_LOCATION, rejected: true };
  }
  if (raw.includes("#") || raw.includes("\\")) {
    return { location: ROOT_LOCATION, rejected: true };
  }
  if (!raw.startsWith("/") || raw.startsWith("//") || SCHEME_PREFIX.test(raw)) {
    return { location: ROOT_LOCATION, rejected: true };
  }

  const qIdx = raw.indexOf("?");
  const rawPath = qIdx === -1 ? raw : raw.slice(0, qIdx);

  if (
    rawPath.includes("@") ||
    rawPath.includes("//") ||
    ENCODED_SEPARATOR_OR_PERCENT_LOOP.test(rawPath) ||
    hasDotSegment(rawPath)
  ) {
    return { location: ROOT_LOCATION, rejected: true };
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return { location: ROOT_LOCATION, rejected: true };
  }

  if (
    CONTROL_CHARS.test(decodedPath) ||
    decodedPath.includes("\\") ||
    decodedPath.includes("//") ||
    hasDotSegment(decodedPath)
  ) {
    return { location: ROOT_LOCATION, rejected: true };
  }

  if (hasForbiddenInternalPrefix(rawPath) || hasForbiddenInternalPrefix(decodedPath)) {
    return { location: ROOT_LOCATION, rejected: true };
  }

  let expectedOrigin: string;
  let parsed: URL;
  try {
    expectedOrigin = new URL(origin).origin;
    parsed = new URL(raw, expectedOrigin);
  } catch {
    return { location: ROOT_LOCATION, rejected: true };
  }

  if (
    parsed.origin !== expectedOrigin ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== rawPath
  ) {
    return { location: ROOT_LOCATION, rejected: true };
  }

  const pathname = normalizeRoutePath(parsed.pathname);
  if (hasForbiddenInternalPrefix(pathname)) {
    return { location: ROOT_LOCATION, rejected: true };
  }

  const search = parsed.search;
  return {
    location: { pathname, search, fullPath: `${pathname}${search}` },
    rejected: false,
  };
}
