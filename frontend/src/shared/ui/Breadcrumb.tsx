/** Accessible breadcrumb navigation (FE04-T05 / UX02-T05). */

import { AppLink } from "../../app/router";
import type { BreadcrumbItem } from "../../app/routeRegistry";

export interface BreadcrumbProps {
  readonly items: readonly BreadcrumbItem[];
}

export function Breadcrumb(props: BreadcrumbProps) {
  const { items } = props;
  if (items.length === 0) {
    return null;
  }

  return (
    <nav aria-label="Breadcrumb" className="ml-breadcrumb" data-testid="app-breadcrumb">
      <ol>
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1;
          return (
            <li key={`${item.label}-${idx}`} className="ml-breadcrumb-item">
              {idx > 0 && (
                <span className="ml-breadcrumb-sep" aria-hidden="true">
                  /
                </span>
              )}
              {item.to && !isLast ? (
                <AppLink to={item.to}>{item.label}</AppLink>
              ) : (
                <span
                  className={isLast ? "ml-breadcrumb-current" : undefined}
                  aria-current={isLast ? "page" : undefined}
                >
                  {item.label}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
