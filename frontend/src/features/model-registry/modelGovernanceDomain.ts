/**
 * Pure, workload-independent domain validation, handoff parsing, lineage/evaluation
 * consistency checks, and non-idempotent approval reconciliation logic for
 * FE-PR10 Model Registry & Governance (B5).
 */

import type {
  ApprovalEnvironment,
  ModelApprovalRecord,
  ModelApprovalResponse,
  ModelBindingSummary,
  ModelContractResponse,
  ModelFamilyResponse,
  ModelLineageResponse,
  TrainingBinding,
  TrainingEvaluation,
} from "../../api/management/client";
import { TransportError, type JsonResponse } from "../../api/transport/httpClient";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import {
  isValidImmutableResourceRef,
  SAFE_RESOURCE_KEY_PATTERN,
  SAFE_SHA256_DIGEST_PATTERN,
  verifyApprovalIdentity,
  verifyEvaluationIdentity,
  verifyModelBindingIdentity,
  type ApprovalRecordRef,
  type EvaluationResultRef,
  type HandoffIdentityCheckResult,
  type ModelBindingRef,
} from "../../shared/workflow/contextHandoff";

export const SAFE_MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/;

export const APPROVAL_ENVIRONMENTS: readonly ApprovalEnvironment[] = Object.freeze([
  "dev",
  "staging",
  "prod",
]);

export const APPROVED_POLICY_DECISION = "APPROVED_BY_POLICY" as const;

export const DEFAULT_GOVERNANCE_PAGE_LIMIT = 25;

export function invalidGovernanceEvidence(
  response: JsonResponse<unknown>,
  message = "Model governance evidence could not be verified.",
): never {
  throw new TransportError({
    kind: "invalid_response",
    status: response.status,
    requestId: response.requestId,
    contentType: response.contentType,
    errorCode: "INVALID_RESPONSE",
    message,
  });
}

/**
 * Checks whether the current authenticated principal holds `ml:model:approve`
 * (returned by Identity `/api/v1/identity/me` as sorted dotted `"ml.model.approve"`,
 * or colon-scoped `"ml:model:approve"`).
 *
 * Distinct from the `model-registry` capability (which maps to `ml:model:read` only).
 */
export function hasModelApprovalPermission(session: SessionSnapshot): boolean {
  if (session.status !== "authenticated" || session.principal === null) {
    return false;
  }
  const perms = session.principal.permissions;
  return perms.includes("ml.model.approve") || perms.includes("ml:model:approve");
}

export function isApprovalEnvironment(value: unknown): value is ApprovalEnvironment {
  return value === "dev" || value === "staging" || value === "prod";
}

export function isApprovalEligibleDecision(decision: string): boolean {
  return decision === APPROVED_POLICY_DECISION;
}

export function isValidBindingSummary(row: ModelBindingSummary): boolean {
  return (
    Boolean(row) &&
    SAFE_RESOURCE_KEY_PATTERN.test(row.binding_id) &&
    SAFE_MODEL_NAME_PATTERN.test(row.registered_name) &&
    SAFE_RESOURCE_KEY_PATTERN.test(row.model_version) &&
    SAFE_SHA256_DIGEST_PATTERN.test(row.manifest_digest) &&
    SAFE_SHA256_DIGEST_PATTERN.test(row.binding_digest)
  );
}

export function isValidBindingSummaryPage(items: readonly ModelBindingSummary[]): boolean {
  if (!Array.isArray(items)) return false;
  const seen = new Set<string>();
  for (const row of items) {
    if (!isValidBindingSummary(row) || seen.has(row.binding_id)) {
      return false;
    }
    seen.add(row.binding_id);
  }
  return true;
}

export function isValidBindingDetail(detail: TrainingBinding, expectedBindingId: string): boolean {
  return (
    Boolean(detail) &&
    detail.binding_id === expectedBindingId &&
    SAFE_RESOURCE_KEY_PATTERN.test(detail.binding_id) &&
    SAFE_MODEL_NAME_PATTERN.test(detail.registered_name) &&
    SAFE_RESOURCE_KEY_PATTERN.test(detail.model_version) &&
    SAFE_SHA256_DIGEST_PATTERN.test(detail.manifest_digest)
  );
}

export function isValidModelFamily(family: ModelFamilyResponse, expectedName: string): boolean {
  return (
    Boolean(family) &&
    family.registered_name === expectedName &&
    SAFE_MODEL_NAME_PATTERN.test(family.registered_name) &&
    Number.isSafeInteger(family.version_count) &&
    family.version_count >= 0
  );
}

/**
 * Locate and strictly verify the matching `BindingSummary` row for an already verified
 * `ModelBindingResponse` detail so `binding_digest` is established from backend evidence
 * without fabricating or substituting `manifest_digest`.
 */
export function resolveVerifiedBindingDigestFromPage(
  items: readonly ModelBindingSummary[],
  detail: TrainingBinding,
):
  | { readonly kind: "matched"; readonly summary: ModelBindingSummary }
  | { readonly kind: "not_on_page" }
  | { readonly kind: "inconsistent"; readonly reason: string } {
  const row = items.find((item) => item.binding_id === detail.binding_id);
  if (!row) {
    return { kind: "not_on_page" };
  }
  if (!isValidBindingSummary(row)) {
    return {
      kind: "inconsistent",
      reason: `Binding summary for '${detail.binding_id}' failed identity or SHA-256 digest validation.`,
    };
  }
  if (
    row.registered_name !== detail.registered_name ||
    row.model_version !== detail.model_version ||
    row.manifest_digest !== detail.manifest_digest
  ) {
    return {
      kind: "inconsistent",
      reason: `Binding summary for '${detail.binding_id}' does not match detail name/version/manifest_digest.`,
    };
  }
  return { kind: "matched", summary: row };
}

/**
 * Parse a pasted B4/shared RoleHandoffCard text containing an immutable `kind=model_binding` line.
 * Tolerates optional `handoff_role=`, `destination=`, `request_id=`, `operator_cli_only=` header/footer lines
 * emitted by `buildCopyableRoleHandoffText`, while strictly rejecting malformed, truncated, or duplicate entries.
 */
export function parseModelBindingHandoff(value: string): ModelBindingRef | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    return null;
  }
  const lines = value
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("kind=model_binding "));
  if (lines.length !== 1) {
    return null;
  }
  const tokens = lines[0]!.split(/\s+/);
  if (tokens[0] !== "kind=model_binding") {
    return null;
  }
  const fields = new Map<string, string>();
  const allowedKeys = new Set([
    "binding_id",
    "registered_name",
    "model_version",
    "manifest_digest",
    "binding_digest",
  ]);
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const eqIdx = token.indexOf("=");
    if (eqIdx <= 0 || eqIdx === token.length - 1) {
      return null;
    }
    const key = token.slice(0, eqIdx);
    const val = token.slice(eqIdx + 1);
    if (!allowedKeys.has(key) || fields.has(key)) {
      return null;
    }
    fields.set(key, val);
  }
  const bindingId = fields.get("binding_id");
  if (!bindingId) {
    return null;
  }
  const ref: ModelBindingRef = {
    kind: "model_binding",
    binding_id: bindingId,
    registered_name: fields.get("registered_name"),
    model_version: fields.get("model_version"),
    manifest_digest: fields.get("manifest_digest"),
    binding_digest: fields.get("binding_digest"),
  };
  return isValidImmutableResourceRef(ref) ? ref : null;
}

/**
 * Verify a pasted `ModelBindingRef` against authoritative `GET /bindings/{binding_id}` detail
 * and optional separately verified `binding_digest` from `GET /bindings`.
 */
export function verifyPastedModelBindingHandoff(
  expected: ModelBindingRef,
  detail: TrainingBinding,
  verifiedBindingDigest: string | null,
): HandoffIdentityCheckResult {
  const baseCheck = verifyModelBindingIdentity(
    {
      kind: "model_binding",
      binding_id: expected.binding_id,
      registered_name: expected.registered_name,
      model_version: expected.model_version,
      manifest_digest: expected.manifest_digest,
    },
    detail,
  );
  if (!baseCheck.matched) {
    return baseCheck;
  }
  if (expected.binding_digest !== undefined) {
    if (verifiedBindingDigest === null) {
      return {
        matched: false,
        reason:
          "The handoff specifies a binding_digest, which could not be verified from authorized binding summary evidence.",
      };
    }
    if (verifiedBindingDigest !== expected.binding_digest) {
      return {
        matched: false,
        reason: `Authoritative binding_digest for '${detail.binding_id}' does not match the pasted handoff reference.`,
      };
    }
  }
  return { matched: true };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate `GET /api/v1/model_registry/bindings/{binding_id}/contract`.
 * Preserves partial contract semantics: `status === "incomplete"` may still carry a verified
 * technical `contract` + `contract_digest` when reviewed `usage` is absent or unverified.
 */
export function isValidModelContract(
  data: ModelContractResponse,
  expectedBindingId: string,
  expectedManifestDigest: string,
): boolean {
  if (!data || data.binding_id !== expectedBindingId || data.manifest_digest !== expectedManifestDigest) {
    return false;
  }
  if (data.status !== "complete" && data.status !== "incomplete") {
    return false;
  }
  const hasContract = data.contract !== null;
  if (hasContract) {
    const c = data.contract!;
    if (
      typeof data.contract_digest !== "string" ||
      !SAFE_SHA256_DIGEST_PATTERN.test(data.contract_digest) ||
      c.contract_version !== "prediction-contract-v1" ||
      (c.registry_backend !== "local" && c.registry_backend !== "mlflow") ||
      typeof c.input_schema_version !== "string" ||
      !c.input_schema_version ||
      typeof c.output_schema_version !== "string" ||
      !c.output_schema_version ||
      !isPlainRecord(c.input_schema) ||
      !isPlainRecord(c.output_schema) ||
      !isPlainRecord(c.request_example) ||
      !isPlainRecord(c.input_units) ||
      !isPlainRecord(c.limits) ||
      !isPlainRecord(c.preprocessing) ||
      !isPlainRecord(c.output_semantics)
    ) {
      return false;
    }
  } else if (data.contract_digest !== null) {
    return false;
  }

  const hasUsage = data.usage !== null;
  if (hasUsage) {
    if (
      !isPlainRecord(data.usage) ||
      !Object.values(data.usage).every((v) => typeof v === "string") ||
      !Number.isSafeInteger(data.usage_revision) ||
      (data.usage_revision ?? 0) < 1
    ) {
      return false;
    }
  } else if (data.usage_revision !== null) {
    return false;
  }

  if (data.status === "complete" && (!hasContract || !hasUsage)) {
    return false;
  }
  return true;
}

/**
 * Validate `GET /api/v1/model_registry/bindings/{binding_id}/lineage`.
 * Uses B5's own `"complete" | "incomplete"` contract (never importing B3's dataset lineage enum).
 */
export function isValidModelLineage(
  data: ModelLineageResponse,
  expectedBindingId: string,
  expectedManifestDigest: string,
): boolean {
  if (
    !data ||
    data.binding_id !== expectedBindingId ||
    data.manifest_digest !== expectedManifestDigest ||
    typeof data.run_id !== "string" ||
    data.run_id.trim().length === 0 ||
    (data.status !== "complete" && data.status !== "incomplete")
  ) {
    return false;
  }
  if (data.training !== null) {
    const t = data.training;
    if (
      !SAFE_RESOURCE_KEY_PATTERN.test(t.job_id) ||
      !SAFE_RESOURCE_KEY_PATTERN.test(t.attempt_id) ||
      !Number.isSafeInteger(t.attempt_number) ||
      t.attempt_number < 1 ||
      !SAFE_SHA256_DIGEST_PATTERN.test(t.spec_digest) ||
      !SAFE_RESOURCE_KEY_PATTERN.test(t.recipe_id) ||
      !SAFE_RESOURCE_KEY_PATTERN.test(t.recipe_version)
    ) {
      return false;
    }
  }
  if (data.dataset !== null) {
    const d = data.dataset;
    if (
      data.training === null ||
      !SAFE_RESOURCE_KEY_PATTERN.test(d.id) ||
      d.id === "latest" ||
      !SAFE_RESOURCE_KEY_PATTERN.test(d.version) ||
      !SAFE_SHA256_DIGEST_PATTERN.test(d.content_digest)
    ) {
      return false;
    }
  }
  if (data.status === "complete" && (data.training === null || data.dataset === null)) {
    return false;
  }
  return true;
}

/** Validate one persisted evaluation record against the active binding identity and manifest digest. */
export function isValidEvaluationRecord(
  record: TrainingEvaluation,
  expectedBinding: Pick<TrainingBinding, "binding_id" | "manifest_digest">,
): boolean {
  if (
    !record ||
    !SAFE_RESOURCE_KEY_PATTERN.test(record.evaluation_id) ||
    record.model_binding_id !== expectedBinding.binding_id ||
    record.manifest_digest !== expectedBinding.manifest_digest ||
    !SAFE_SHA256_DIGEST_PATTERN.test(record.dataset_digest) ||
    !SAFE_SHA256_DIGEST_PATTERN.test(record.report_digest) ||
    typeof record.policy_version !== "string" ||
    record.policy_version.trim().length === 0 ||
    typeof record.evaluator_version !== "string" ||
    record.evaluator_version.trim().length === 0 ||
    typeof record.decision !== "string" ||
    record.decision.trim().length === 0 ||
    !Number.isFinite(record.created_at) ||
    !isPlainRecord(record.metrics)
  ) {
    return false;
  }
  return Object.values(record.metrics).every(
    (value) =>
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)),
  );
}

export function isValidEvaluationPage(
  items: readonly TrainingEvaluation[],
  expectedBinding: Pick<TrainingBinding, "binding_id" | "manifest_digest">,
): boolean {
  if (!Array.isArray(items)) return false;
  const seen = new Set<string>();
  for (const record of items) {
    if (!isValidEvaluationRecord(record, expectedBinding) || seen.has(record.evaluation_id)) {
      return false;
    }
    seen.add(record.evaluation_id);
  }
  return true;
}

export type DatasetDigestComparison = "matched" | "mismatch" | "unavailable";

/**
 * Compare an evaluation's `dataset_digest` against authorized dataset lineage when available.
 * Never fabricates dataset identity when lineage is legitimately unavailable.
 */
export function compareEvaluationDatasetWithLineage(
  evaluation: Pick<TrainingEvaluation, "dataset_digest">,
  lineage: ModelLineageResponse | null,
): DatasetDigestComparison {
  if (!lineage || lineage.dataset === null) {
    return "unavailable";
  }
  return lineage.dataset.content_digest === evaluation.dataset_digest ? "matched" : "mismatch";
}

export interface ExpectedApprovalIdentity {
  readonly tenantId: string;
  readonly actorId: string;
  readonly bindingId: string;
  readonly evaluationId: string;
  readonly reportDigest: string;
  readonly bindingDigest: string;
  readonly environment: ApprovalEnvironment;
}

/**
 * Strictly verify the HTTP 201 `ApprovalResponse` against the reviewed request, expected digests,
 * and initiating authenticated principal (tenant + approver).
 */
export function isValidApprovalCreateResponse(
  response: ModelApprovalResponse,
  expected: ExpectedApprovalIdentity,
): boolean {
  return (
    Boolean(response) &&
    SAFE_RESOURCE_KEY_PATTERN.test(response.approval_id) &&
    response.tenant_id === expected.tenantId &&
    response.approver_id === expected.actorId &&
    response.model_binding_id === expected.bindingId &&
    response.evaluation_id === expected.evaluationId &&
    response.report_digest === expected.reportDigest &&
    response.binding_digest === expected.bindingDigest &&
    response.environment === expected.environment
  );
}

export function matchesApprovalReadback(record: ModelApprovalRecord, expected: ModelApprovalRecord | ModelApprovalResponse): boolean {
  return record.approval_id === expected.approval_id &&
    record.model_binding_id === expected.model_binding_id &&
    record.evaluation_id === expected.evaluation_id &&
    record.report_digest === expected.report_digest &&
    record.binding_digest === expected.binding_digest &&
    record.environment === expected.environment;
}

export function isValidApprovalRecord(
  record: ModelApprovalRecord,
  expectedBindingId: string,
  expectedBindingDigest?: string | null,
): boolean {
  if (
    !record ||
    !SAFE_RESOURCE_KEY_PATTERN.test(record.approval_id) ||
    record.model_binding_id !== expectedBindingId ||
    !SAFE_RESOURCE_KEY_PATTERN.test(record.evaluation_id) ||
    !SAFE_SHA256_DIGEST_PATTERN.test(record.report_digest) ||
    !SAFE_SHA256_DIGEST_PATTERN.test(record.binding_digest) ||
    !isApprovalEnvironment(record.environment) ||
    !Number.isFinite(record.created_at)
  ) {
    return false;
  }
  if (expectedBindingDigest && record.binding_digest !== expectedBindingDigest) {
    return false;
  }
  return true;
}

export function isValidApprovalHistoryPage(
  items: readonly ModelApprovalRecord[],
  expectedBindingId: string,
  expectedBindingDigest?: string | null,
): boolean {
  if (!Array.isArray(items)) return false;
  const seen = new Set<string>();
  for (const record of items) {
    if (
      !isValidApprovalRecord(record, expectedBindingId, expectedBindingDigest) ||
      seen.has(record.approval_id)
    ) {
      return false;
    }
    seen.add(record.approval_id);
  }
  return true;
}

export interface ApprovalIntentMatchCriteria {
  readonly bindingId: string;
  readonly evaluationId: string;
  readonly reportDigest: string;
  readonly bindingDigest: string;
  readonly environment: ApprovalEnvironment;
  readonly knownPreSubmissionApprovalIds: readonly string[];
}

export type ApprovalReconciliationMatchKind =
  | "not_matching"
  | "preexisting_match"
  | "new_candidate_match";

/**
 * Classify a durable `ApprovalRecord` from history against an unresolved approval intent.
 * Because `ApprovalRecord` omits `approver_id` and concurrent users may create equivalent approvals,
 * matching records are ALWAYS labeled as candidate evidence without claiming actor attribution.
 */
export function classifyApprovalReconciliationCandidate(
  record: ModelApprovalRecord,
  intent: ApprovalIntentMatchCriteria,
): ApprovalReconciliationMatchKind {
  const fieldsMatch =
    record.model_binding_id === intent.bindingId &&
    record.evaluation_id === intent.evaluationId &&
    record.report_digest === intent.reportDigest &&
    record.binding_digest === intent.bindingDigest &&
    record.environment === intent.environment;
  if (!fieldsMatch) {
    return "not_matching";
  }
  return intent.knownPreSubmissionApprovalIds.includes(record.approval_id)
    ? "preexisting_match"
    : "new_candidate_match";
}

export interface DeploymentHandoffInput {
  readonly binding: TrainingBinding;
  readonly bindingDigest: string | null;
  readonly evaluation: TrainingEvaluation | null;
  readonly approval: ModelApprovalRecord;
  readonly lineage?: ModelLineageResponse | null;
}

export type DeploymentHandoffVerification =
  | {
      readonly ok: true;
      readonly resources: readonly [ModelBindingRef, EvaluationResultRef, ApprovalRecordRef];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/**
 * Verify cross-record consistency across binding, binding digest, persisted evaluation, and
 * immutable approval before producing the FE10-T08 / B6 Deployment Workspace handoff bundle.
 */
export function verifyDeploymentHandoffBundle(
  input: DeploymentHandoffInput,
): DeploymentHandoffVerification {
  const { binding, bindingDigest, evaluation, approval, lineage } = input;
  if (!bindingDigest || !SAFE_SHA256_DIGEST_PATTERN.test(bindingDigest)) {
    return {
      ok: false,
      reason:
        "A verified binding_digest from authorized binding summary evidence is required before producing a Deployment Workspace handoff.",
    };
  }
  if (!isValidApprovalRecord(approval, binding.binding_id, bindingDigest)) {
    return {
      ok: false,
      reason:
        "Selected approval record does not match the verified binding identity and binding_digest.",
    };
  }
  if (!evaluation) {
    return {
      ok: false,
      reason: `Corresponding persisted evaluation '${approval.evaluation_id}' has not been verified from authorized evaluation results.`,
    };
  }
  if (!isValidEvaluationRecord(evaluation, binding)) {
    return {
      ok: false,
      reason: `Evaluation '${evaluation.evaluation_id}' does not match binding '${binding.binding_id}' and manifest_digest.`,
    };
  }
  if (!isApprovalEligibleDecision(evaluation.decision)) {
    return {
      ok: false,
      reason: `Evaluation '${evaluation.evaluation_id}' decision '${evaluation.decision}' is not '${APPROVED_POLICY_DECISION}'.`,
    };
  }
  if (
    evaluation.evaluation_id !== approval.evaluation_id ||
    evaluation.report_digest !== approval.report_digest
  ) {
    return {
      ok: false,
      reason: `Approval '${approval.approval_id}' references evaluation '${approval.evaluation_id}' (report_digest ${approval.report_digest}), which does not match loaded evaluation '${evaluation.evaluation_id}' (report_digest ${evaluation.report_digest}).`,
    };
  }

  if (compareEvaluationDatasetWithLineage(evaluation, lineage ?? null) === "mismatch") {
    return {
      ok: false,
      reason: "The evaluation dataset_digest conflicts with the authorized model lineage.",
    };
  }

  const bindingRef: ModelBindingRef = {
    kind: "model_binding",
    binding_id: binding.binding_id,
    registered_name: binding.registered_name,
    model_version: binding.model_version,
    manifest_digest: binding.manifest_digest,
    binding_digest: bindingDigest,
  };
  const evalRef: EvaluationResultRef = {
    kind: "evaluation_result",
    evaluation_id: evaluation.evaluation_id,
    model_binding_id: evaluation.model_binding_id,
    report_digest: evaluation.report_digest,
  };
  const approvalRef: ApprovalRecordRef = {
    kind: "approval_record",
    approval_id: approval.approval_id,
    model_binding_id: approval.model_binding_id,
    environment: approval.environment,
  };

  if (
    !isValidImmutableResourceRef(bindingRef) ||
    !isValidImmutableResourceRef(evalRef) ||
    !isValidImmutableResourceRef(approvalRef) ||
    !verifyModelBindingIdentity(bindingRef, { ...binding, binding_digest: bindingDigest }).matched ||
    !verifyEvaluationIdentity(evalRef, evaluation).matched ||
    !verifyApprovalIdentity(approvalRef, approval).matched
  ) {
    return {
      ok: false,
      reason: "Immutable handoff identity verification failed across binding, evaluation, and approval.",
    };
  }

  return {
    ok: true,
    resources: [bindingRef, evalRef, approvalRef],
  };
}

export function formatEvaluationMetricValue(value: number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return "null (missing)";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return String(value);
}
