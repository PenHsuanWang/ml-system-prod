import type {
  DeploymentAccepted, DeploymentDetail, DeploymentEvent, DeploymentRecord, ManagementEndpoint,
} from "../../api/management/client";
import type { EndpointDetail } from "../../api/prediction/client";
import { TransportError, type JsonResponse } from "../../api/transport/httpClient";
import { assertValidEndpointId } from "../../api/transport/urlResolver";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import {
  DEPLOYMENT_SETTLED_STATES, DEPLOYMENT_TRANSITIONAL_STATES,
} from "../../shared/observation/jobObservation";
import {
  isValidImmutableResourceRef, SAFE_RESOURCE_KEY_PATTERN, SAFE_SHA256_DIGEST_PATTERN,
  type ApprovalRecordRef, type EvaluationResultRef, type ModelBindingRef,
} from "../../shared/workflow/contextHandoff";
import {
  isApprovalEnvironment, parseModelBindingHandoff, SAFE_MODEL_NAME_PATTERN,
} from "../model-registry/modelGovernanceDomain";

export const deploymentStates = [...DEPLOYMENT_TRANSITIONAL_STATES, ...DEPLOYMENT_SETTLED_STATES];

function safeKey(value: unknown): value is string {
  return typeof value === "string" && SAFE_RESOURCE_KEY_PATTERN.test(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && SAFE_SHA256_DIGEST_PATTERN.test(value);
}

function revision(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function generation(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value > 0;
}

export function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    assertValidEndpointId(value);
    return true;
  } catch {
    return false;
  }
}

export function rejectDeploymentEvidence(response: JsonResponse<unknown>, message = "Deployment evidence could not be verified."): never {
  throw new TransportError({
    kind: "invalid_response", status: response.status, requestId: response.requestId,
    contentType: response.contentType, errorCode: "INVALID_RESPONSE", message,
  });
}

export function validDeploymentDetail(value: DeploymentDetail, id: string) {
  return value?.deployment_id === id && validEndpoint(value.endpoint_id) &&
    generation(value.generation) && safeKey(value.model_binding_id) && safeKey(value.approval_id) &&
    deploymentStates.includes(value.state) && value.desired_state === "ACTIVE" && value.observed_state === value.state;
}

export function sameGeneration(value: DeploymentDetail | DeploymentRecord, expected: DeploymentDetail | DeploymentRecord) {
  return value.deployment_id === expected.deployment_id && value.endpoint_id === expected.endpoint_id &&
    value.generation === expected.generation && value.model_binding_id === expected.model_binding_id &&
    value.approval_id === expected.approval_id;
}

export function validDeploymentPage(rows: readonly DeploymentRecord[], endpoint?: string) {
  return new Set(rows.map(row => row?.deployment_id)).size === rows.length &&
    rows.every((row, index) => {
      if (!row || !safeKey(row.deployment_id) || !validEndpoint(row.endpoint_id) ||
          (endpoint !== undefined && row.endpoint_id !== endpoint) || !generation(row.generation) ||
          !deploymentStates.includes(row.state) || !safeKey(row.model_binding_id) || !safeKey(row.approval_id) ||
          typeof row.resources_released !== "boolean" || typeof row.routed !== "boolean" ||
          (row.routed && (row.state !== "ACTIVE" || row.resources_released)) ||
          !revision(row.route_revision) || !revision(row.expected_route_revision) ||
          !digest(row.spec_digest) || !digest(row.manifest_digest) || !safeKey(row.model_version) ||
          typeof row.registered_name !== "string" || !SAFE_MODEL_NAME_PATTERN.test(row.registered_name) ||
          !isApprovalEnvironment(row.environment)) return false;
      const prior = rows[index - 1];
      return !prior || prior.endpoint_id < row.endpoint_id ||
        (prior.endpoint_id === row.endpoint_id && prior.generation > row.generation);
    });
}

export function validManagementEndpoint(row: ManagementEndpoint, endpoint?: string) {
  if (!row || !validEndpoint(row.endpoint_id) || (endpoint !== undefined && row.endpoint_id !== endpoint) ||
      !revision(row.route_revision) || row.readiness !== "unknown") return false;
  if (row.route_state === "active") {
    return safeKey(row.deployment_id) && generation(row.generation) && safeKey(row.model_binding_id) &&
      safeKey(row.approval_id) && typeof row.registered_name === "string" &&
      SAFE_MODEL_NAME_PATTERN.test(row.registered_name) && safeKey(row.model_version) &&
      digest(row.manifest_digest) && isApprovalEnvironment(row.environment);
  }
  return (row.route_state === "unassigned" || row.route_state === "inconsistent") &&
    [row.deployment_id, row.generation, row.model_binding_id, row.approval_id,
      row.registered_name, row.model_version, row.manifest_digest, row.environment].every(value => value === null);
}

export function validEventPage(rows: readonly DeploymentEvent[], id: string) {
  return new Set(rows.map(row => row?.event_id)).size === rows.length &&
    rows.every((row, index) => row && safeKey(row.event_id) && row.deployment_id === id &&
      row.action === "deployment.create" && Number.isFinite(row.created_at) &&
      (index === 0 || rows[index - 1]!.created_at <= row.created_at));
}

export function conflictsWithFixedRouteIdentity(detail: DeploymentDetail, route: ManagementEndpoint | null, row?: DeploymentRecord) {
  if (row && !sameGeneration(row, detail)) return true;
  if (!route || route.route_state !== "active" ||
      (route.deployment_id !== detail.deployment_id && route.generation !== detail.generation)) return false;
  return route.deployment_id !== detail.deployment_id || route.endpoint_id !== detail.endpoint_id ||
    route.generation !== detail.generation || route.model_binding_id !== detail.model_binding_id ||
    route.approval_id !== detail.approval_id ||
    !!row && (row.manifest_digest !== route.manifest_digest || row.registered_name !== route.registered_name ||
      row.model_version !== route.model_version || row.environment !== route.environment);
}

export function routeMatch(detail: DeploymentDetail, route: ManagementEndpoint | null, row?: DeploymentRecord) {
  if (!route) return "Route readback unavailable";
  if (route.route_state !== "active") return route.route_state === "unassigned" ? "Endpoint is unassigned" : "SQL assignment is inconsistent";
  if (route.endpoint_id !== detail.endpoint_id || route.deployment_id !== detail.deployment_id) return "Another generation is routed";
  if (conflictsWithFixedRouteIdentity(detail, route, row) || detail.state !== "ACTIVE" ||
      (row && (row.route_revision !== route.route_revision || row.state !== detail.state || !row.routed))) return "SQL observations disagree";
  return "matched";
}

export function gatewayMatches(route: ManagementEndpoint, endpoint: EndpointDetail) {
  return route.route_state === "active" && endpoint.route_state === "active" && endpoint.readiness === "unknown" &&
    route.endpoint_id === endpoint.endpoint_id && route.route_revision === endpoint.route_revision &&
    route.deployment_id === endpoint.deployment_id && route.generation === endpoint.generation &&
    route.model_binding_id === endpoint.model_binding_id && route.registered_name === endpoint.registered_model &&
    route.model_version === endpoint.model_version && route.manifest_digest === endpoint.manifest_digest;
}

export interface DeploymentHandoff {
  readonly binding: ModelBindingRef & {
    readonly registered_name: string;
    readonly model_version: string;
    readonly manifest_digest: string;
    readonly binding_digest: string;
  };
  readonly evaluation: EvaluationResultRef;
  readonly approval: ApprovalRecordRef;
}

export function parseDeploymentHandoff(text: string): DeploymentHandoff | null {
  if (text.length > 4096) return null;
  const lines = text.trim().split(/\r?\n/).filter(line => line.startsWith("kind="));
  if (lines.length !== 3) return null;
  const binding = parseModelBindingHandoff(lines.find(line => line.startsWith("kind=model_binding ")) ?? "");
  const evaluationLine = lines.find(line => line.startsWith("kind=evaluation_result ")) ?? "";
  const approvalLine = lines.find(line => line.startsWith("kind=approval_record ")) ?? "";
  const evaluation = /^kind=evaluation_result evaluation_id=(\S+) model_binding_id=(\S+) report_digest=(\S+)$/.exec(evaluationLine);
  const approval = /^kind=approval_record approval_id=(\S+) model_binding_id=(\S+) environment=(\S+)$/.exec(approvalLine);
  if (!binding?.registered_name || !binding.model_version || !binding.manifest_digest || !binding.binding_digest ||
      !evaluation || !approval || !isApprovalEnvironment(approval[3]) ||
      binding.binding_id !== evaluation[2] || binding.binding_id !== approval[2]) return null;
  const evaluationRef: EvaluationResultRef = {
    kind: "evaluation_result", evaluation_id: evaluation[1]!, model_binding_id: evaluation[2]!, report_digest: evaluation[3]!,
  };
  const approvalRef: ApprovalRecordRef = {
    kind: "approval_record", approval_id: approval[1]!, model_binding_id: approval[2]!, environment: approval[3],
  };
  if (!isValidImmutableResourceRef(evaluationRef) || !isValidImmutableResourceRef(approvalRef)) return null;
  return { binding: { ...binding, registered_name: binding.registered_name, model_version: binding.model_version,
    manifest_digest: binding.manifest_digest, binding_digest: binding.binding_digest }, evaluation: evaluationRef, approval: approvalRef };
}

export interface DeploymentIntent {
  readonly kind: "create" | "rollback";
  readonly endpointId: string;
  readonly bindingId: string;
  readonly approvalId: string;
  readonly historicalId?: string;
  readonly governance?: DeploymentHandoff;
  readonly knownIds: readonly string[];
  readonly newestObserved: number | null;
  readonly routeRevision: number | null;
  readonly epoch: number;
  readonly tenantId: string;
  readonly actorId: string;
}

export function validAdmission(response: JsonResponse<DeploymentAccepted>, intent: DeploymentIntent) {
  const value = response.data;
  return response.status === 202 && safeKey(value?.deployment_id) && generation(value.generation) &&
    value.state === "REQUESTED" && value.deployment_id !== intent.historicalId &&
    !intent.knownIds.includes(value.deployment_id) &&
    (intent.newestObserved === null || value.generation > intent.newestObserved);
}

export function matchesAdmission(detail: DeploymentDetail, accepted: DeploymentAccepted, intent: DeploymentIntent) {
  return detail.deployment_id === accepted.deployment_id && detail.generation === accepted.generation &&
    detail.endpoint_id === intent.endpointId && detail.model_binding_id === intent.bindingId && detail.approval_id === intent.approvalId;
}

export function sameAuthority(session: SessionSnapshot, intent: DeploymentIntent) {
  return session.status === "authenticated" && session.epoch === intent.epoch &&
    session.principal?.tenant_id === intent.tenantId && session.principal?.user_id === intent.actorId;
}

export function hasDeployPermission(session: SessionSnapshot) {
  return !!session.principal?.permissions.some(value => value === "ml.deploy" || value === "ml:deploy");
}

export function hasDeploymentReadPermission(session: SessionSnapshot) {
  return hasDeployPermission(session) || !!session.principal?.permissions.some(value =>
    value === "ml:deployment:read" || value === "ml.deployment.read");
}
