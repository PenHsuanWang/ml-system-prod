/**
 * Platform Operations & Diagnostics Page (`/operations` and `/diagnostics`).
 *
 * Displays dual-service platform discovery, independent Management & Prediction Gateway
 * capabilities, session principal diagnostics, and static contract build-input provenance.
 */

import { DEFAULT_PUBLIC_SERVICES_CONFIG } from "../../api/config";
import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { ManagementPlatformInfo } from "../../api/management/client";
import type { PredictionPlatformInfo } from "../../api/prediction/client";
import { useCapabilities } from "../../app/CapabilitiesContext";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import type {
  CapabilityLoadState,
  ValidatedCapability,
} from "../../shared/capabilities/capabilities";
import {
  Button,
  ErrorState,
  PageHeader,
  ResourceDetailLayout,
  StatusIndicator,
} from "../../shared/ui";

export type PlatformInfo = ManagementPlatformInfo | PredictionPlatformInfo;

export interface ServiceProbeState {
  readonly state: "loading" | "connected" | "error";
  readonly httpStatus: number | null;
  readonly requestId: string | null;
  readonly info: PlatformInfo | null;
  readonly errorMessage: string | null;
  readonly errorKind: string | null;
  readonly errorCode: string | null;
}

export function ServiceDiscoveryCard(props: {
  readonly title: string;
  readonly prefix: string;
  readonly expectedRole: string;
  readonly probe: ServiceProbeState;
}) {
  const { title, prefix, expectedRole, probe } = props;
  return (
    <section className="ml-card" data-testid={`service-${expectedRole}`}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 10,
        }}
      >
        <h2 className="ml-card-title" style={{ margin: 0 }}>
          {title}
        </h2>
        <StatusIndicator
          label={
            probe.state === "loading"
              ? "Checking..."
              : probe.state === "connected"
                ? "Reachable"
                : "Error"
          }
          tone={
            probe.state === "connected" ? "ok" : probe.state === "loading" ? "info" : "danger"
          }
        />
      </div>

      <dl className="ml-dl">
        <dt>Public Prefix</dt>
        <dd>
          <code>{prefix}</code>
        </dd>
        <dt>Expected Role</dt>
        <dd>
          <code>{expectedRole}</code>
        </dd>
        <dt>Discovery Status</dt>
        <dd data-testid={`status-${expectedRole}`}>
          {probe.state === "loading"
            ? "Checking public discovery..."
            : probe.state === "connected"
              ? "Public discovery reachable"
              : "Discovery check failed"}
        </dd>
        <dt>Observed Service Identity</dt>
        <dd data-testid={`identity-${expectedRole}`}>
          <code>{probe.info?.service ?? "unavailable"}</code>
        </dd>
        <dt>Observed HTTP Status</dt>
        <dd data-testid={`http-status-${expectedRole}`}>{probe.httpStatus ?? "none"}</dd>
        <dt>X-Request-ID</dt>
        <dd>
          <code>{probe.requestId ?? "none"}</code>
        </dd>
      </dl>

      {probe.info && (
        <div style={{ marginTop: 12 }}>
          <h3 style={{ fontSize: 13, margin: "0 0 6px 0" }}>Public Discovery Links</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
            <li>
              OpenAPI: <code>{probe.info.openapi_url}</code>
            </li>
            <li>
              Swagger UI: <code>{probe.info.swagger_url}</code>
            </li>
            <li>
              ReDoc: <code>{probe.info.redoc_url}</code>
            </li>
            <li>
              Capabilities (requires auth): <code>{probe.info.capabilities_url}</code>
            </li>
            {probe.info.identity ? (
              <>
                <li>
                  Identity Login: <code>{probe.info.identity.login_url}</code>
                </li>
                <li>
                  Identity Me: <code>{probe.info.identity.me_url}</code>
                </li>
                <li>
                  Identity Logout: <code>{probe.info.identity.logout_url}</code>
                </li>
              </>
            ) : (
              <li>Identity Links: not advertised on this profile</li>
            )}
          </ul>
        </div>
      )}

      {probe.state === "error" && (
        <div style={{ marginTop: 12 }}>
          <ErrorState
            title={`Error (${probe.errorKind}${probe.errorCode ? ` / ${probe.errorCode}` : ""})`}
            message={probe.errorMessage ?? "Discovery request failed"}
          />
        </div>
      )}
    </section>
  );
}

export function CapabilityStatusCard(props: {
  readonly title: string;
  readonly testId: string;
  readonly state: CapabilityLoadState;
}) {
  const { title, testId, state } = props;
  return (
    <section className="ml-card" data-testid={testId}>
      <h3 className="ml-card-title">{title}</h3>
      <p style={{ margin: "0 0 8px 0", fontSize: 13 }} data-testid={`${testId}-status`}>
        Status: <code>{state.status}</code>
      </p>
      {state.status === "available" && (
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }} data-testid={`${testId}-list`}>
          {state.items.map((item: ValidatedCapability) => (
            <li key={`${item.id}-${item.method}-${item.url}`}>
              <code>{item.id}</code> (<code>{item.method}</code> <code>{item.url}</code>)
              {!item.exposedInProxy ? " [not exposed in proxy]" : ""}
              {!item.known ? " [unknown capability id]" : ""} — {item.description}
            </li>
          ))}
        </ul>
      )}
      {state.status === "empty" && (
        <p style={{ margin: 0, fontSize: 13, color: "var(--ml-ink-secondary)" }}>
          Authenticated, but no capabilities are granted on this service for this account.
        </p>
      )}
      {(state.status === "forbidden" ||
        state.status === "unavailable" ||
        state.status === "unsupported" ||
        state.status === "invalid") && (
        <ErrorState
          title={`Capability Discovery (${state.status})`}
          message={state.failure.message}
          failure={state.failure}
        />
      )}
    </section>
  );
}

export interface PlatformOperationsPageProps {
  readonly session: SessionSnapshot;
  readonly management: ServiceProbeState;
  readonly prediction: ServiceProbeState;
  readonly onRefreshDiagnostics: () => void;
}

export function PlatformOperationsPage(props: PlatformOperationsPageProps) {
  const { session, management, prediction, onRefreshDiagnostics } = props;
  const capabilities = useCapabilities();
  const principal = session.principal;

  return (
    <div data-testid="platform-operations-page">
      <PageHeader
        workspaceLabel="Platform Operations"
        title="Platform Status & Diagnostics"
        subtitle="Observed same-origin service discovery, independent per-service capabilities, session state, and static build-input contract provenance."
        actions={
          <Button size="sm" onClick={onRefreshDiagnostics} data-testid="refresh-diagnostics-button">
            Refresh Diagnostics
          </Button>
        }
      />

      {principal && (
        <ResourceDetailLayout
          title="Authenticated Session Diagnostics"
          testId="session-diagnostics-card"
          metadata={[
            { label: "Tenant ID", value: <code>{principal.tenant_id}</code> },
            { label: "Username", value: <code>{principal.username}</code> },
            { label: "User ID", value: <code>{principal.user_id}</code>, testId: "principal-userid" },
            {
              label: "Identity Permissions",
              value: <code>{principal.permissions.join(", ") || "none"}</code>,
              testId: "principal-permissions",
            },
            {
              label: "Local Expiry Hint",
              value: (
                <code>
                  {session.expiresAtMs ? new Date(session.expiresAtMs).toISOString() : "unknown"}
                </code>
              ),
              testId: "session-expires-at",
            },
          ]}
        />
      )}

      <section data-testid="capabilities-panel" style={{ marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, margin: "0 0 8px 0" }}>Independent Capability Discovery</h2>
        <p style={{ margin: "0 0 10px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
          Queried independently per service under session epoch <code>{session.epoch}</code>.
          Capability presence does not attest to worker, model, or Serving runtime readiness.
        </p>
        <div className="ml-grid-2">
          <CapabilityStatusCard
            title="Management Capabilities"
            testId="capabilities-management"
            state={capabilities.management}
          />
          <CapabilityStatusCard
            title="Prediction Gateway Capabilities"
            testId="capabilities-prediction"
            state={capabilities.prediction}
          />
        </div>
      </section>

      <div className="ml-grid-2">
        <ServiceDiscoveryCard
          title="Management API"
          prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.management.prefix}
          expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.management.expectedRole}
          probe={management}
        />
        <ServiceDiscoveryCard
          title="Prediction Gateway"
          prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.prefix}
          expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.expectedRole}
          probe={prediction}
        />
      </div>

      <ResourceDetailLayout
        title="Contract Bundle Build-Input Metadata"
        testId="contract-build-metadata"
        summaryBanner={
          <p style={{ margin: 0, fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            Static metadata captured when TypeScript types were generated before build; this is
            build-input provenance only, not live runtime attestation.
          </p>
        }
        metadata={[
          { label: "Deployment Profile", value: <code>{CONTRACT_BUILD_METADATA.deployment_profile}</code> },
          { label: "Manifest Provenance Status", value: <code>{CONTRACT_BUILD_METADATA.provenance_status}</code> },
          {
            label: "Manifest Source Revision",
            value: <code>{CONTRACT_BUILD_METADATA.manifest_source_revision ?? "null (UNVERIFIED)"}</code>,
          },
          {
            label: "Observed Build Git Revision",
            value: <code>{CONTRACT_BUILD_METADATA.observed_git_revision ?? "unavailable"}</code>,
          },
          {
            label: "Code Generator",
            value: (
              <code>
                {CONTRACT_BUILD_METADATA.generator.name}@{CONTRACT_BUILD_METADATA.generator.version}
              </code>
            ),
          },
          {
            label: "Management OpenAPI SHA-256",
            value: <code>{CONTRACT_BUILD_METADATA.contracts.management.sha256}</code>,
          },
          {
            label: "Prediction OpenAPI SHA-256",
            value: <code>{CONTRACT_BUILD_METADATA.contracts.prediction.sha256}</code>,
          },
        ]}
      />
    </div>
  );
}
