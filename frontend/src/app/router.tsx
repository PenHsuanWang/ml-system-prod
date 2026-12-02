/**
 * Minimal zero-dependency browser History API router for FE-PR04 (FE04-T01 / FE04-T05).
 *
 * Supports direct URLs, browser refresh, back/forward (`popstate`), programmatic push/replace,
 * and deterministic in-memory mode for SSR/unit tests without introducing a heavy routing
 * dependency or lockfile churn. Preserves strict separation from `/mgmt`, `/gateway`, and `/api`.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";

import { normalizeRoutePath } from "./routeRegistry";

export interface RouterLocation {
  readonly pathname: string;
  readonly search: string;
  readonly fullPath: string;
}

export interface NavigateOptions {
  readonly replace?: boolean;
}

interface RouterContextValue {
  readonly location: RouterLocation;
  readonly navigate: (to: string, options?: NavigateOptions) => void;
}

const FORBIDDEN_INTERNAL_PREFIXES = ["/mgmt", "/gateway", "/api", "/assets"] as const;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_SEPARATOR_OR_PERCENT_LOOP = /%(?:2f|5c|25)/i;
const ROOT_LOCATION: RouterLocation = Object.freeze({
  pathname: "/",
  search: "",
  fullPath: "/",
});

export interface ParsedInternalLocation {
  readonly location: RouterLocation;
  readonly rejected: boolean;
}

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

function parseLocationString(raw: string): RouterLocation {
  return parseInternalLocation(raw).location;
}

function readRawWindowFullPath(): string {
  if (typeof window === "undefined") {
    return "/";
  }
  return `${window.location.pathname}${window.location.search}`;
}

function readWindowLocation(): RouterLocation {
  if (typeof window === "undefined") {
    return ROOT_LOCATION;
  }
  return parseLocationString(readRawWindowFullPath());
}

const RouterContext = createContext<RouterContextValue | null>(null);

export interface RouterProviderProps {
  readonly children: ReactNode;
  /** Optional in-memory initial path for deterministic SSR/unit tests (disables window.history mutations). */
  readonly initialPath?: string;
}

export function RouterProvider(props: RouterProviderProps) {
  const { children, initialPath } = props;
  const memoryMode = initialPath !== undefined || typeof window === "undefined";

  const [location, setLocation] = useState<RouterLocation>(() =>
    initialPath !== undefined ? parseLocationString(initialPath) : readWindowLocation(),
  );

  useEffect(() => {
    if (memoryMode) {
      return;
    }

    // Ensure browser History and router state represent the exact same validated canonical URL.
    const syncWindowToValidated = (): RouterLocation => {
      const rawFullPath = readRawWindowFullPath();
      const validated = parseLocationString(rawFullPath);
      if (rawFullPath !== validated.fullPath) {
        window.history.replaceState(null, "", validated.fullPath);
      }
      return validated;
    };

    const initialValidated = syncWindowToValidated();
    setLocation((prev) => (prev.fullPath === initialValidated.fullPath ? prev : initialValidated));

    const handlePopState = () => {
      setLocation(syncWindowToValidated());
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [memoryMode]);

  const navigate = useCallback(
    (to: string, options: NavigateOptions = {}) => {
      const next = parseLocationString(to);
      if (!memoryMode) {
        const rawCurrentFullPath = readRawWindowFullPath();
        if (rawCurrentFullPath !== next.fullPath) {
          if (options.replace) {
            window.history.replaceState(null, "", next.fullPath);
          } else {
            window.history.pushState(null, "", next.fullPath);
          }
        }
      }
      setLocation(next);
    },
    [memoryMode],
  );

  const value = useMemo<RouterContextValue>(
    () => ({ location, navigate }),
    [location, navigate],
  );

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useLocation(): RouterLocation {
  const ctx = useContext(RouterContext);
  if (!ctx) {
    return readWindowLocation();
  }
  return ctx.location;
}

export function useNavigate(): (to: string, options?: NavigateOptions) => void {
  const ctx = useContext(RouterContext);
  if (!ctx) {
    return () => undefined;
  }
  return ctx.navigate;
}

export interface AppLinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  readonly to: string;
  readonly replace?: boolean;
}

export function AppLink(props: AppLinkProps) {
  const { to, replace, onClick, children, ...rest } = props;
  const navigate = useNavigate();

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    navigate(to, replace ? { replace: true } : undefined);
  };

  return (
    <a href={to} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
}
