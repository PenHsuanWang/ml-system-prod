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

export type StaleContractState =
  | "fresh"
  | "refreshing"
  | "refresh_failed"
  | "awaiting_review";

export type PredictionCapabilityGate =
  | "loading"
  | "available"
  | "missing"
  | "denied"
  | "unavailable";

export interface PredictionSubmissionGuardInput {
  readonly capabilityGate: PredictionCapabilityGate;
  readonly contractComplete: boolean;
  readonly detailKey: string | null;
  readonly draftKey: string | null;
  readonly staleState: StaleContractState;
  readonly detailRefreshing: boolean;
  readonly detailFailed: boolean;
  readonly schemaSupported: boolean;
  readonly draftCanSubmit: boolean;
  readonly hasSerializedBody: boolean;
  readonly submitting: boolean;
}

export interface PredictionSubmissionGuardResult {
  readonly allowed: boolean;
  readonly reason: string | null;
}

/**
 * Single authoritative submission guard for PredictionSpikePanel (F04-A / F04-C).
 * Blocks submission when Prediction capability is unavailable, while detail is stale,
 * refreshing, refresh-failed, awaiting user review, or when the draft belongs to a
 * different endpoint/contract revision.
 */
export function evaluatePredictionSubmissionGuard(
  input: PredictionSubmissionGuardInput,
): PredictionSubmissionGuardResult {
  if (input.capabilityGate !== "available") {
    const reasons: Record<Exclude<PredictionCapabilityGate, "available">, string> = {
      loading: "Waiting for Prediction Gateway capability discovery before enabling submission.",
      missing:
        "Prediction capability is not granted for this account on Prediction Gateway; submission is disabled.",
      denied:
        "Prediction Gateway denied capability discovery (403); submission is disabled.",
      unavailable:
        "Prediction Gateway capabilities are currently unavailable; submission is disabled until capability discovery succeeds.",
    };
    return { allowed: false, reason: reasons[input.capabilityGate] };
  }
  if (!input.contractComplete) {
    return {
      allowed: false,
      reason: "Endpoint contract is incomplete; submission is disabled.",
    };
  }
  if (input.staleState === "refreshing" || input.detailRefreshing) {
    return {
      allowed: false,
      reason: "Refreshing endpoint contract detail; submission is blocked until refresh completes.",
    };
  }
  if (input.staleState === "refresh_failed") {
    return {
      allowed: false,
      reason:
        "Endpoint detail refresh failed after a provenance mismatch; retry refresh before submitting again.",
    };
  }
  if (input.detailFailed) {
    return {
      allowed: false,
      reason:
        "Endpoint detail retrieval failed; cached endpoint detail cannot be used for submission until refresh succeeds.",
    };
  }
  if (input.staleState === "awaiting_review") {
    return {
      allowed: false,
      reason:
        "Endpoint detail was refreshed after a route/model change; acknowledge the refreshed contract before submitting again.",
    };
  }
  if (input.detailKey === null || input.draftKey !== input.detailKey) {
    return {
      allowed: false,
      reason: "Request draft does not match the currently loaded endpoint contract.",
    };
  }
  if (!input.schemaSupported || !input.draftCanSubmit || !input.hasSerializedBody) {
    return {
      allowed: false,
      reason: "Request payload does not satisfy the active runtime input contract.",
    };
  }
  if (input.submitting) {
    return { allowed: false, reason: "Prediction request is already in flight." };
  }
  return { allowed: true, reason: null };
}
