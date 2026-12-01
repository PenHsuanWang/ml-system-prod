/** Browser-visible public routing configuration for Management and Prediction Gateway. */

export type ServiceKey = "management" | "prediction";
export type ExpectedServiceRole = "management" | "prediction-gateway";

export interface PublicServiceRoute {
  readonly key: ServiceKey;
  readonly prefix: string;
  readonly expectedRole: ExpectedServiceRole;
}

export interface PublicServicesConfig {
  readonly management: PublicServiceRoute & {
    readonly key: "management";
    readonly expectedRole: "management";
  };
  readonly prediction: PublicServiceRoute & {
    readonly key: "prediction";
    readonly expectedRole: "prediction-gateway";
  };
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const PREFIX_PATTERN = /^\/[a-z0-9][a-z0-9_-]{0,31}$/;

function validatePrefix(prefix: unknown, label: string): string {
  if (typeof prefix !== "string" || !PREFIX_PATTERN.test(prefix)) {
    throw new ConfigError(
      `${label} prefix must be a single lowercase root-relative segment (e.g. /mgmt)`,
    );
  }
  return prefix;
}

/** Validate browser-visible service prefixes and expected service identities (fail closed). */
export function validatePublicServicesConfig(
  config: PublicServicesConfig,
): PublicServicesConfig {
  const mgmtPrefix = validatePrefix(config.management?.prefix, "management");
  const predPrefix = validatePrefix(config.prediction?.prefix, "prediction");

  if (config.management.key !== "management" || config.management.expectedRole !== "management") {
    throw new ConfigError("management route must declare expectedRole 'management'");
  }
  if (
    config.prediction.key !== "prediction" ||
    config.prediction.expectedRole !== "prediction-gateway"
  ) {
    throw new ConfigError("prediction route must declare expectedRole 'prediction-gateway'");
  }
  if (mgmtPrefix === predPrefix) {
    throw new ConfigError("management and prediction prefixes must be distinct");
  }
  if (mgmtPrefix.startsWith(`${predPrefix}/`) || predPrefix.startsWith(`${mgmtPrefix}/`)) {
    throw new ConfigError("management and prediction prefixes must not overlap");
  }

  return Object.freeze({
    management: Object.freeze({
      key: "management" as const,
      prefix: mgmtPrefix,
      expectedRole: "management" as const,
    }),
    prediction: Object.freeze({
      key: "prediction" as const,
      prefix: predPrefix,
      expectedRole: "prediction-gateway" as const,
    }),
  });
}

export const DEFAULT_PUBLIC_SERVICES_CONFIG: PublicServicesConfig =
  validatePublicServicesConfig({
    management: {
      key: "management",
      prefix: "/mgmt",
      expectedRole: "management",
    },
    prediction: {
      key: "prediction",
      prefix: "/gateway",
      expectedRole: "prediction-gateway",
    },
  });

/** Exact cross-service identity routes Prediction discovery is allowed to advertise. */
export function trustedIdentityPaths(
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
): readonly string[] {
  const base = `${config.management.prefix}/api/v1/identity`;
  return Object.freeze([`${base}/login`, `${base}/me`, `${base}/logout`]);
}
