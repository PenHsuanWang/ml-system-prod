/**
 * Prediction submission identity capture and response provenance comparison (FE03-T08).
 *
 * Compares only common applicable fields between EndpointDetail and PredictionProvenance.
 * Never fabricates `spec_digest` on EndpointDetail and never relabels results after route changes.
 */

import type { EndpointDetail, PredictionProvenance } from "../../api/prediction/client";

export interface CapturedEndpointIdentity {
  readonly endpoint_id: string;
  readonly deployment_id: string;
  readonly generation: number;
  readonly registered_model: string;
  readonly model_version: string;
  readonly input_schema_version: string | null;
  readonly manifest_digest: string;
}

export interface ProvenanceDiff {
  readonly field: keyof CapturedEndpointIdentity;
  readonly discovered: string | number | null;
  readonly executed: string | number;
}

export interface ProvenanceComparison {
  readonly matched: boolean;
  readonly diffs: readonly ProvenanceDiff[];
}

export function captureEndpointIdentity(detail: EndpointDetail): CapturedEndpointIdentity {
  return Object.freeze({
    endpoint_id: detail.endpoint_id,
    deployment_id: detail.deployment_id,
    generation: detail.generation,
    registered_model: detail.registered_model,
    model_version: detail.model_version,
    input_schema_version:
      detail.contract?.input_schema_version ?? detail.input_schema_version ?? null,
    manifest_digest: detail.manifest_digest,
  });
}

export function compareProvenanceWithDiscovery(
  captured: CapturedEndpointIdentity,
  provenance: PredictionProvenance,
): ProvenanceComparison {
  const diffs: ProvenanceDiff[] = [];
  const check = (
    field: keyof CapturedEndpointIdentity,
    discovered: string | number | null,
    executed: string | number,
  ): void => {
    if (discovered !== null && discovered !== executed) {
      diffs.push({ field, discovered, executed });
    }
  };

  check("endpoint_id", captured.endpoint_id, provenance.endpoint_id);
  check("deployment_id", captured.deployment_id, provenance.deployment_id);
  check("generation", captured.generation, provenance.generation);
  check("registered_model", captured.registered_model, provenance.registered_model);
  check("model_version", captured.model_version, provenance.model_version);
  check("input_schema_version", captured.input_schema_version, provenance.input_schema_version);
  check("manifest_digest", captured.manifest_digest, provenance.manifest_digest);

  return {
    matched: diffs.length === 0,
    diffs,
  };
}
