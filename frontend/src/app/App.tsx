import { useCallback, useEffect, useRef, useState } from "react";

import { DEFAULT_PUBLIC_SERVICES_CONFIG } from "../api/config";
import { CONTRACT_BUILD_METADATA } from "../api/contractMetadata";
import { ManagementApiClient, type ManagementPlatformInfo } from "../api/management/client";
import { PredictionApiClient, type PredictionPlatformInfo } from "../api/prediction/client";
import { TransportError } from "../api/transport/httpClient";
import { UrlResolutionError } from "../api/transport/urlResolver";

type PlatformInfo = ManagementPlatformInfo | PredictionPlatformInfo;

interface ServiceProbeState {
  readonly state: "loading" | "connected" | "error";
  readonly httpStatus: number | null;
  readonly requestId: string | null;
  readonly info: PlatformInfo | null;
  readonly errorMessage: string | null;
  readonly errorKind: string | null;
  readonly errorCode: string | null;
}

const INITIAL_STATE: ServiceProbeState = {
  state: "loading",
  httpStatus: null,
  requestId: null,
  info: null,
  errorMessage: null,
  errorKind: null,
  errorCode: null,
};

function toErrorState(error: unknown): ServiceProbeState {
  if (error instanceof TransportError) {
    return {
      state: "error",
      httpStatus: error.status,
      requestId: error.requestId,
      info: null,
      errorMessage: error.message,
      errorKind: error.kind,
      errorCode: error.errorCode,
    };
  }
  if (error instanceof UrlResolutionError) {
    return {
      state: "error",
      httpStatus: null,
      requestId: null,
      info: null,
      errorMessage: error.message,
      errorKind: error.code,
      errorCode: error.code,
    };
  }
  return {
    state: "error",
    httpStatus: null,
    requestId: null,
    info: null,
    errorMessage: "Unexpected client error",
    errorKind: "unknown",
    errorCode: null,
  };
}

function ServiceCard(props: {
  readonly title: string;
  readonly prefix: string;
  readonly expectedRole: string;
  readonly probe: ServiceProbeState;
}) {
  const { title, prefix, expectedRole, probe } = props;
  return (
    <section
      data-testid={`service-${expectedRole}`}
      style={{
        border: "1px solid #cbd5e1",
        borderRadius: 6,
        padding: 16,
        marginBottom: 16,
        backgroundColor: "#ffffff",
      }}
    >
      <h2 style={{ marginTop: 0 }}>{title}</h2>
      <dl style={{ display: "grid", gridTemplateColumns: "180px 1fr", rowGap: 6, margin: 0 }}>
        <dt>Public Prefix</dt>
        <dd style={{ margin: 0 }}>
          <code>{prefix}</code>
        </dd>
        <dt>Expected Role</dt>
        <dd style={{ margin: 0 }}>
          <code>{expectedRole}</code>
        </dd>
        <dt>Discovery Status</dt>
        <dd style={{ margin: 0 }} data-testid={`status-${expectedRole}`}>
          {probe.state === "loading"
            ? "Checking public discovery..."
            : probe.state === "connected"
              ? "Public discovery reachable"
              : "Discovery check failed"}
        </dd>
        <dt>Observed Service Identity</dt>
        <dd style={{ margin: 0 }} data-testid={`identity-${expectedRole}`}>
          <code>{probe.info?.service ?? "unavailable"}</code>
        </dd>
        <dt>Observed HTTP Status</dt>
        <dd style={{ margin: 0 }} data-testid={`http-status-${expectedRole}`}>
          {probe.httpStatus ?? "none"}
        </dd>
        <dt>X-Request-ID</dt>
        <dd style={{ margin: 0 }}>
          <code>{probe.requestId ?? "none"}</code>
        </dd>
      </dl>

      {probe.info && (
        <div style={{ marginTop: 12 }}>
          <h3 style={{ fontSize: 14, marginBottom: 6 }}>Public Discovery Links</h3>
          <ul style={{ margin: 0, paddingLeft: 20 }}>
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
        <div
          role="alert"
          style={{
            marginTop: 12,
            padding: 10,
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: 4,
            color: "#991b1b",
          }}
        >
          <strong>
            Error ({probe.errorKind}
            {probe.errorCode ? ` / ${probe.errorCode}` : ""}):
          </strong>{" "}
          {probe.errorMessage}
        </div>
      )}
    </section>
  );
}

const managementClient = new ManagementApiClient();
const predictionClient = new PredictionApiClient();

export function App() {
  const [management, setManagement] = useState<ServiceProbeState>(INITIAL_STATE);
  const [prediction, setPrediction] = useState<ServiceProbeState>(INITIAL_STATE);
  const abortRef = useRef<AbortController | null>(null);

  const runDiagnostics = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setManagement(INITIAL_STATE);
    setPrediction(INITIAL_STATE);

    void managementClient
      .getPlatformInfo({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setManagement({
          state: "connected",
          httpStatus: res.status,
          requestId: res.requestId,
          info: res.data,
          errorMessage: null,
          errorKind: null,
          errorCode: null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setManagement(toErrorState(error));
      });

    void predictionClient
      .getPlatformInfo({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setPrediction({
          state: "connected",
          httpStatus: res.status,
          requestId: res.requestId,
          info: res.data,
          errorMessage: null,
          errorKind: null,
          errorCode: null,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPrediction(toErrorState(error));
      });
  }, []);

  useEffect(() => {
    runDiagnostics();
    return () => {
      abortRef.current?.abort();
    };
  }, [runDiagnostics]);

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        maxWidth: 880,
        margin: "24px auto",
        padding: "0 16px",
        color: "#0f172a",
      }}
    >
      <header style={{ marginBottom: 20 }}>
        <h1 style={{ marginBottom: 6 }}>
          Enterprise ML Platform — Frontend Integration Diagnostics
        </h1>
        <p style={{ marginTop: 0, color: "#475569" }}>
          FE-PR01 unauthenticated dual-service transport diagnostic page. Reachable public
          discovery confirms same-origin proxy routing only; it does not indicate authentication,
          dependency readiness, or production qualification.
        </p>
        <button
          type="button"
          onClick={runDiagnostics}
          style={{
            padding: "8px 14px",
            borderRadius: 4,
            border: "1px solid #334155",
            backgroundColor: "#f8fafc",
            cursor: "pointer",
          }}
        >
          Refresh Diagnostics
        </button>
      </header>

      <ServiceCard
        title="Management API"
        prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.management.prefix}
        expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.management.expectedRole}
        probe={management}
      />

      <ServiceCard
        title="Prediction Gateway"
        prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.prefix}
        expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.expectedRole}
        probe={prediction}
      />

      <section
        data-testid="contract-build-metadata"
        style={{
          border: "1px solid #cbd5e1",
          borderRadius: 6,
          padding: 16,
          backgroundColor: "#f8fafc",
        }}
      >
        <h2 style={{ marginTop: 0 }}>Contract Bundle Build-Input Metadata</h2>
        <p style={{ marginTop: 0, fontSize: 13, color: "#475569" }}>
          Static metadata captured when TypeScript types were generated before build; this is
          build-input provenance only, not live runtime attestation.
        </p>
        <dl style={{ display: "grid", gridTemplateColumns: "210px 1fr", rowGap: 6, margin: 0 }}>
          <dt>Deployment Profile</dt>
          <dd style={{ margin: 0 }}>
            <code>{CONTRACT_BUILD_METADATA.deployment_profile}</code>
          </dd>
          <dt>Manifest Provenance Status</dt>
          <dd style={{ margin: 0 }}>
            <code>{CONTRACT_BUILD_METADATA.provenance_status}</code>
          </dd>
          <dt>Manifest Source Revision</dt>
          <dd style={{ margin: 0 }}>
            <code>{CONTRACT_BUILD_METADATA.manifest_source_revision ?? "null (UNVERIFIED)"}</code>
          </dd>
          <dt>Observed Build Git Revision</dt>
          <dd style={{ margin: 0 }}>
            <code>{CONTRACT_BUILD_METADATA.observed_git_revision ?? "unavailable"}</code>
          </dd>
          <dt>Code Generator</dt>
          <dd style={{ margin: 0 }}>
            <code>
              {CONTRACT_BUILD_METADATA.generator.name}@{CONTRACT_BUILD_METADATA.generator.version}
            </code>
          </dd>
          <dt>Management OpenAPI SHA-256</dt>
          <dd style={{ margin: 0, wordBreak: "break-all" }}>
            <code>{CONTRACT_BUILD_METADATA.contracts.management.sha256}</code>
          </dd>
          <dt>Prediction OpenAPI SHA-256</dt>
          <dd style={{ margin: 0, wordBreak: "break-all" }}>
            <code>{CONTRACT_BUILD_METADATA.contracts.prediction.sha256}</code>
          </dd>
        </dl>
      </section>
    </main>
  );
}
