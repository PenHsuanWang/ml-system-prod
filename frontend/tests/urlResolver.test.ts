import { describe, expect, it } from "vitest";

import {
  ConfigError,
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  validatePublicServicesConfig,
} from "../src/api/config";
import {
  resolveAdvertisedUrl,
  resolveOperationUrl,
  UrlResolutionError,
} from "../src/api/transport/urlResolver";

const ORIGIN = "http://127.0.0.1:8080";

describe("Public service configuration validation", () => {
  it("accepts the default /mgmt and /gateway service configuration", () => {
    expect(DEFAULT_PUBLIC_SERVICES_CONFIG.management.prefix).toBe("/mgmt");
    expect(DEFAULT_PUBLIC_SERVICES_CONFIG.management.expectedRole).toBe("management");
    expect(DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.prefix).toBe("/gateway");
    expect(DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.expectedRole).toBe("prediction-gateway");
  });

  it.each([
    [
      "duplicate prefixes",
      {
        management: { key: "management" as const, prefix: "/mgmt", expectedRole: "management" as const },
        prediction: { key: "prediction" as const, prefix: "/mgmt", expectedRole: "prediction-gateway" as const },
      },
    ],
    [
      "trailing slash in prefix",
      {
        management: { key: "management" as const, prefix: "/mgmt/", expectedRole: "management" as const },
        prediction: { key: "prediction" as const, prefix: "/gateway", expectedRole: "prediction-gateway" as const },
      },
    ],
    [
      "absolute URL as prefix",
      {
        management: { key: "management" as const, prefix: "http://evil.test/mgmt", expectedRole: "management" as const },
        prediction: { key: "prediction" as const, prefix: "/gateway", expectedRole: "prediction-gateway" as const },
      },
    ],
  ])("rejects invalid configuration: %s", (_label, invalidConfig) => {
    expect(() => validatePublicServicesConfig(invalidConfig)).toThrow(ConfigError);
  });
});

describe("resolveOperationUrl", () => {
  it("resolves generated Management and Prediction operation paths with their configured prefixes", () => {
    expect(
      resolveOperationUrl("management", "/api/v1/platform/info", DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toBe("/mgmt/api/v1/platform/info");
    expect(
      resolveOperationUrl("prediction", "/api/v1/platform/info", DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toBe("/gateway/api/v1/platform/info");
    expect(
      resolveOperationUrl("prediction", "/health/live", DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toBe("/gateway/health/live");
  });

  it.each([
    ["already prefixed with own prefix", "management" as const, "/mgmt/api/v1/platform/info"],
    ["already prefixed with other prefix", "management" as const, "/gateway/api/v1/platform/info"],
    ["cross-origin absolute URL", "management" as const, "https://evil.example/api/v1/platform/info"],
    ["protocol-relative URL", "prediction" as const, "//evil.example/api/v1/platform/info"],
    ["dot-segment traversal", "management" as const, "/api/v1/../health/live"],
    ["encoded traversal", "prediction" as const, "/api/%2e%2e/mgmt/api/v1/platform/info"],
    ["backslash confusion", "management" as const, "/api\\v1\\platform\\info"],
    ["encoded forward slash", "management" as const, "/api%2fv1/platform/info"],
    ["fragment", "management" as const, "/api/v1/platform/info#top"],
  ])("rejects unsafe operation path: %s", (_label, service, path) => {
    expect(() =>
      resolveOperationUrl(service, path, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toThrow(UrlResolutionError);
  });
});

describe("resolveAdvertisedUrl", () => {
  it("accepts valid prefixed hypermedia URLs without double-prepending", () => {
    expect(
      resolveAdvertisedUrl("management", "/mgmt/openapi.json", DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toBe("/mgmt/openapi.json");
    expect(
      resolveAdvertisedUrl("management", "/mgmt/api/v1/identity/login", DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toBe("/mgmt/api/v1/identity/login");
    expect(
      resolveAdvertisedUrl("prediction", "/gateway/openapi.json", DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toBe("/gateway/openapi.json");
    expect(
      resolveAdvertisedUrl("prediction", "/gateway/docs", DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN),
    ).toBe("/gateway/docs");
  });

  it.each([
    "/mgmt/api/v1/identity/login",
    "/mgmt/api/v1/identity/me",
    "/mgmt/api/v1/identity/logout",
  ])("allows Prediction discovery to follow the approved trusted identity link %s", (identityUrl) => {
    expect(
      resolveAdvertisedUrl("prediction", identityUrl, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN, {
        allowTrustedIdentity: true,
      }),
    ).toBe(identityUrl);
  });

  it.each([
    ["arbitrary Management route even with identity exception", "prediction" as const, "/mgmt/api/v1/training/jobs", true],
    ["Management identity admin route with identity exception", "prediction" as const, "/mgmt/api/v1/identity/users", true],
    ["Management identity login with unexpected query string", "prediction" as const, "/mgmt/api/v1/identity/login?next=//evil", true],
    ["Management identity login without opt-in flag", "prediction" as const, "/mgmt/api/v1/identity/login", false],
    ["missing service prefix", "management" as const, "/openapi.json", false],
    ["duplicated Management prefix", "management" as const, "/mgmt/mgmt/openapi.json", false],
    ["duplicated Prediction prefix", "prediction" as const, "/gateway/gateway/openapi.json", false],
    ["prefix lookalike (/gateway-other)", "prediction" as const, "/gateway-other/openapi.json", false],
    ["prefix lookalike (/mgmt-admin)", "management" as const, "/mgmt-admin/openapi.json", false],
    ["same-origin wrong-service path on Management", "management" as const, "/gateway/openapi.json", false],
    ["same-origin wrong-service path on Prediction", "prediction" as const, "/mgmt/openapi.json", false],
    ["cross-origin absolute URL", "management" as const, "https://attacker.example/mgmt/openapi.json", false],
    ["unexpected same-origin absolute URL", "management" as const, `${ORIGIN}/mgmt/openapi.json`, false],
    ["protocol-relative URL", "prediction" as const, "//attacker.example/gateway/openapi.json", false],
    ["javascript scheme", "management" as const, "javascript:alert(1)", false],
    ["embedded credentials in authority", "management" as const, "http://user:pass@127.0.0.1:8080/mgmt/openapi.json", false],
    ["at-sign in path", "management" as const, "/mgmt/@attacker/openapi.json", false],
    ["dot-segment traversal escaping service prefix", "prediction" as const, "/gateway/../mgmt/api/v1/training/jobs", false],
    ["encoded dot-segment traversal", "prediction" as const, "/gateway/%2e%2e/mgmt/api/v1/training/jobs", false],
    ["uppercase encoded dot-segment traversal", "management" as const, "/mgmt/%2E%2E/gateway/openapi.json", false],
    ["backslash path confusion", "management" as const, "/mgmt\\..\\gateway\\openapi.json", false],
    ["encoded backslash", "management" as const, "/mgmt/%5c../gateway/openapi.json", false],
    ["encoded forward slash", "prediction" as const, "/gateway%2fopenapi.json", false],
    ["malformed percent encoding", "management" as const, "/mgmt/%ZZ/openapi.json", false],
    ["duplicate slashes", "management" as const, "/mgmt//openapi.json", false],
    ["fragment", "management" as const, "/mgmt/docs#section", false],
    ["empty string", "management" as const, "", false],
    ["bare prefix without resource path", "gateway" === "gateway" ? ("prediction" as const) : ("management" as const), "/gateway", false],
  ])("rejects unsafe advertised URL: %s", (_label, service, candidate, allowTrustedIdentity) => {
    expect(() =>
      resolveAdvertisedUrl(service, candidate, DEFAULT_PUBLIC_SERVICES_CONFIG, ORIGIN, {
        allowTrustedIdentity,
      }),
    ).toThrow(UrlResolutionError);
  });
});
