import { describe, expect, it } from "vitest";

import { DEFAULT_PUBLIC_SERVICES_CONFIG } from "../src/api/config";
import {
  DEFAULT_UI_FALLBACK_ROUTE,
  resolveSafeReturnTo,
  validateReturnTo,
} from "../src/shared/auth/returnTo";

const ORIGIN = "http://127.0.0.1:8080";

describe("FE02-V09: Safe returnTo validation and route protection", () => {
  it.each([
    ["/", "/"],
    ["/diagnostics", "/diagnostics"],
    ["/diagnostics?section=capabilities", "/diagnostics?section=capabilities"],
    ["/diagnostics?section=session&tab=prediction", "/diagnostics?section=session&tab=prediction"],
  ])("accepts allowlisted same-origin UI route: %s", (input, expected) => {
    expect(validateReturnTo(input, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN)).toBe(expected);
    expect(resolveSafeReturnTo(input, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN)).toBe(expected);
  });

  it.each([
    ["cross-origin https URL", "https://untrusted.example/path"],
    ["protocol-relative URL", "//untrusted.example/path"],
    ["backslash protocol confusion", "/\\untrusted.example/path"],
    ["Management logout API path", "/mgmt/api/v1/identity/logout"],
    ["Prediction Gateway predict path", "/gateway/api/v1/prediction/predict"],
    ["dot-segment traversal", "/../restricted"],
    ["encoded dot-segment traversal", "/%2e%2e/restricted"],
    ["double-encoded traversal", "/%252e%252e/restricted"],
    ["javascript scheme", "javascript:alert(1)"],
    ["embedded credentials", "http://user:pass@127.0.0.1:8080/diagnostics"],
    ["control character", "/diagnostics\r\nSet-Cookie:a=b"],
    ["encoded forward slash", "/diagnostics%2fadmin"],
    ["encoded backslash", "/diagnostics%5cadmin"],
    ["fragment", "/diagnostics#section"],
    ["unprefixed API path", "/api/v1/platform/info"],
    ["docs path under mgmt", "/mgmt/docs"],
    ["login redirect loop", "/login"],
    ["unlisted UI route", "/admin/users"],
    ["sensitive query parameter", "/diagnostics?token=secret"],
    ["unknown query parameter value", "/diagnostics?section=evil"],
    ["empty string", ""],
    ["non-string input", null],
  ])("rejects unsafe returnTo (%s) and falls back to /", (_label, candidate) => {
    expect(validateReturnTo(candidate, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN)).toBeNull();
    expect(resolveSafeReturnTo(candidate, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN)).toBe(
      DEFAULT_UI_FALLBACK_ROUTE,
    );
  });
});
