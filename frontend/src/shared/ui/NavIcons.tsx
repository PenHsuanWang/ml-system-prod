/**
 * Restrained native inline SVG iconography for Application Shell navigation and controls
 * following Design System 2.0 iconography rules (16px/20px, 1.75px stroke, currentColor,
 * zero external dependencies, decorative icons hidden from assistive technology).
 */

import type { NavIconId } from "./shellNavigation";

export type ShellControlIconId =
  | NavIconId
  | "sidebar-toggle"
  | "chevron-down"
  | "lock"
  | "close"
  | "brand";

export function ShellIcon(props: {
  readonly name: ShellControlIconId;
  readonly size?: "sm" | "md";
}) {
  const { name, size = "sm" } = props;
  const cls = size === "md" ? "ml-icon ml-icon-md" : "ml-icon";
  const shared = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    focusable: "false" as const,
    className: cls,
  };

  switch (name) {
    case "brand":
      return (
        <svg {...shared}>
          <rect x="3" y="3" width="8" height="8" rx="2" />
          <rect x="13" y="3" width="8" height="8" rx="2" />
          <rect x="3" y="13" width="8" height="8" rx="2" />
          <circle cx="17" cy="17" r="4" />
        </svg>
      );
    case "sidebar-toggle":
      return (
        <svg {...shared}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M9 4v16" />
        </svg>
      );
    case "chevron-down":
      return (
        <svg {...shared}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case "lock":
      return (
        <svg {...shared}>
          <rect x="5" y="11" width="14" height="9" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </svg>
      );
    case "close":
      return (
        <svg {...shared}>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
      );
    case "home":
      return (
        <svg {...shared}>
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5 9.5V20h14V9.5" />
          <path d="M9.5 20v-6h5v6" />
        </svg>
      );
    case "database":
      return (
        <svg {...shared}>
          <ellipse cx="12" cy="5.5" rx="7.5" ry="2.5" />
          <path d="M4.5 5.5v13c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5v-13" />
          <path d="M4.5 12c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5" />
        </svg>
      );
    case "source":
      return (
        <svg {...shared}>
          <path d="M10 13a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L11 6.3" />
          <path d="M14 11a4 4 0 0 0-5.7 0L5.5 13.8a4 4 0 0 0 5.7 5.7l1.8-1.8" />
        </svg>
      );
    case "ingestion":
      return (
        <svg {...shared}>
          <path d="M12 4v11" />
          <path d="m7.5 10.5 4.5 4.5 4.5-4.5" />
          <path d="M4 19h16" />
        </svg>
      );
    case "snapshot":
      return (
        <svg {...shared}>
          <rect x="3" y="4" width="18" height="4" rx="1" />
          <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" />
          <path d="M9.5 12.5h5" />
        </svg>
      );
    case "builder":
      return (
        <svg {...shared}>
          <path d="m14.7 6.3 3 3-9.4 9.4H5.3v-3l9.4-9.4Z" />
          <path d="m12.5 8.5 3 3" />
        </svg>
      );
    case "build-job":
      return (
        <svg {...shared}>
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "dataset":
      return (
        <svg {...shared}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 10h18" />
          <path d="M9 10v10" />
        </svg>
      );
    case "recipe":
      return (
        <svg {...shared}>
          <path d="M6 3h9l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" />
          <path d="M14 3v5h5" />
          <path d="M8 13h8" />
          <path d="M8 17h5" />
        </svg>
      );
    case "training-job":
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="m10 8.5 6 3.5-6 3.5v-7Z" />
        </svg>
      );
    case "model":
      return (
        <svg {...shared}>
          <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" />
          <path d="M12 12 20 7.5" />
          <path d="M12 12v9" />
          <path d="M12 12 4 7.5" />
        </svg>
      );
    case "deployment":
      return (
        <svg {...shared}>
          <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z" />
          <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z" />
        </svg>
      );
    case "service":
      return (
        <svg {...shared}>
          <circle cx="6" cy="12" r="2.5" />
          <circle cx="18" cy="6" r="2.5" />
          <circle cx="18" cy="18" r="2.5" />
          <path d="M8.3 10.9 15.7 7.1" />
          <path d="M8.3 13.1 15.7 16.9" />
        </svg>
      );
    case "status":
      return (
        <svg {...shared}>
          <path d="M3 12h4l2.5-6 4 12 2.5-6H21" />
        </svg>
      );
    case "diagnostics":
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      );
    case "spike":
      return (
        <svg {...shared}>
          <path d="M9 3h6" />
          <path d="M10 3v5.5L5.2 17.6A2 2 0 0 0 7 20.5h10a2 2 0 0 0 1.8-2.9L14 8.5V3" />
        </svg>
      );
  }
}
