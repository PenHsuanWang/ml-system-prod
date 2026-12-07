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

import {
  parseInternalLocation,
  ROOT_LOCATION,
  type ParsedInternalLocation,
  type RouterLocation,
} from "../shared/navigation/internalLocation";

export { parseInternalLocation, type ParsedInternalLocation, type RouterLocation };

export interface NavigateOptions {
  readonly replace?: boolean;
}

interface RouterContextValue {
  readonly location: RouterLocation;
  readonly navigate: (to: string, options?: NavigateOptions) => void;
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
