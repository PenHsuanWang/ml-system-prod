/**
 * Epoch-scoped Integration Spike workspace composing Resource Discovery,
 * Prediction Contract & Execution, and Training Job Polling (FE-PR03).
 *
 * Mounted inside the epoch-keyed QueryClientProvider so logout, 401 invalidation,
 * and account switches unmount all Spike state and clear compiled schema caches.
 */

import { useEffect, useState } from "react";

import type { TrainingJobSummary } from "../../api/management/client";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import type { PredictionCapabilityGate } from "../../shared/prediction/provenance";
import { PredictionSpikePanel } from "./PredictionSpikePanel";
import { ResourceDiscoveryPanel } from "./ResourceDiscoveryPanel";
import { TrainingJobPollingPanel } from "./TrainingJobPollingPanel";

export interface IntegrationSpikeWorkspaceProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly restoredRoute: string | null;
  readonly predictionCapabilityGate: PredictionCapabilityGate;
}

const SAFE_ENDPOINT_PARAM = /^[a-z][a-z0-9-]{0,63}$/;
const SAFE_JOB_PARAM = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function extractInitialParam(route: string | null, key: string, pattern: RegExp): string | null {
  const source =
    route ??
    (typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}`
      : null);
  if (!source) return null;
  const qIndex = source.indexOf("?");
  if (qIndex === -1) return null;
  const val = new URLSearchParams(source.slice(qIndex + 1)).get(key);
  return val && pattern.test(val) ? val : null;
}

export function IntegrationSpikeWorkspace(props: IntegrationSpikeWorkspaceProps) {
  const { runtime, session, restoredRoute, predictionCapabilityGate } = props;

  const [selectedEndpointId, setSelectedEndpointId] = useState<string | null>(() =>
    extractInitialParam(restoredRoute, "endpoint", SAFE_ENDPOINT_PARAM),
  );
  const [selectedEndpointUrl, setSelectedEndpointUrl] = useState<string | undefined>(undefined);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(() =>
    extractInitialParam(restoredRoute, "job", SAFE_JOB_PARAM),
  );
  const [selectedJobSummary, setSelectedJobSummary] = useState<TrainingJobSummary | undefined>(
    undefined,
  );

  // When a deep-link route is restored after sign-in, select the allowlisted resource for read-only re-fetch.
  useEffect(() => {
    if (!restoredRoute) return;
    const ep = extractInitialParam(restoredRoute, "endpoint", SAFE_ENDPOINT_PARAM);
    if (ep) {
      setSelectedEndpointId(ep);
      setSelectedEndpointUrl(undefined);
    }
    const job = extractInitialParam(restoredRoute, "job", SAFE_JOB_PARAM);
    if (job) {
      setSelectedJobId(job);
      setSelectedJobSummary(undefined);
    }
  }, [restoredRoute]);

  return (
    <div data-testid="integration-spike-workspace">
      <ResourceDiscoveryPanel
        runtime={runtime}
        session={session}
        selectedEndpointId={selectedEndpointId}
        onSelectEndpoint={(id, detailUrl) => {
          setSelectedEndpointId(id);
          setSelectedEndpointUrl(detailUrl);
        }}
        selectedJobId={selectedJobId}
        onSelectJob={(id, summary) => {
          setSelectedJobId(id);
          setSelectedJobSummary(summary);
        }}
      />

      <PredictionSpikePanel
        key={selectedEndpointId ?? "none"}
        runtime={runtime}
        session={session}
        endpointId={selectedEndpointId}
        advertisedDetailUrl={selectedEndpointUrl}
        predictionCapabilityGate={predictionCapabilityGate}
      />

      <TrainingJobPollingPanel
        key={selectedJobId ?? "none"}
        runtime={runtime}
        session={session}
        jobId={selectedJobId}
        summary={selectedJobSummary}
      />
    </div>
  );
}
