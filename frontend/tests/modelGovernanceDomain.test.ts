/**
 * FE-PR10 (B5) Model Registry & Governance Domain & API Client Regression Suite.
 *
 * Covers pure domain validators, B4 handoff parsing/verification, binding digest resolution,
 * partial contract/usage semantics, lineage & evaluation validation, approval creation response
 * checks, non-idempotent reconciliation classification, B6 handoff bundle verification, and
 * ManagementApiClient request/header/status enforcement (NO Idempotency-Key on approval).
 */

import { describe, expect, it } from "vitest";

import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { assertValidModelName } from "../src/api/transport/urlResolver";
import {
  classifyApprovalReconciliationCandidate,
  compareEvaluationDatasetWithLineage,
  formatEvaluationMetricValue,
  hasModelApprovalPermission,
  isValidApprovalCreateResponse,
  isValidBindingSummaryPage,
  isValidModelContract,
  isValidModelLineage,
  parseModelBindingHandoff,
  resolveVerifiedBindingDigestFromPage,
  verifyDeploymentHandoffBundle,
  verifyPastedModelBindingHandoff,
} from "../src/features/model-registry/modelGovernanceDomain";
import type { SessionSnapshot } from "../src/shared/auth/sessionManager";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);
const DIGEST_D = "d".repeat(64);
const DIGEST_E = "e".repeat(64);

const BASE_BINDING = {
  binding_id: "bind-ebm-1",
  registered_name: "ebm-demo-model",
  model_version: "v1",
  manifest_digest: DIGEST_A,
};

const BASE_SUMMARY = {
  ...BASE_BINDING,
  binding_digest: DIGEST_B,
};

const BASE_EVAL = {
  evaluation_id: "eval-1",
  model_binding_id: "bind-ebm-1",
  manifest_digest: DIGEST_A,
  dataset_digest: DIGEST_C,
  policy_version: "ebm-policy-v1",
  evaluator_version: "ebm-eval-v1",
  decision: "APPROVED_BY_POLICY",
  metrics: {
    accuracy: null,
    samples: 120,
    lots: 6,
    cdf_anchor_smooth_l1: 0.042,
    lot_mean_raw_score_cdf_pearson: 0.91,
    quality_policy_configured: true,
  },
  report_digest: DIGEST_D,
  created_at: 1_760_000_000,
};

const BASE_APPROVAL = {
  approval_id: "appr-1",
  model_binding_id: "bind-ebm-1",
  evaluation_id: "eval-1",
  report_digest: DIGEST_D,
  binding_digest: DIGEST_B,
  environment: "staging" as const,
  created_at: 1_760_000_500,
};

const BASE_TECH_CONTRACT = {
  contract_version: "prediction-contract-v1" as const,
  input_schema_version: "ebm-tensor-v1",
  output_schema_version: "ebm-score-v1",
  input_schema: {
    type: "object",
    required: ["instances"],
    properties: {
      instances: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        items: {
          type: "object",
          required: ["features"],
          properties: {
            features: {
              type: "array",
              minItems: 2,
              maxItems: 2,
              items: { type: "array", minItems: 4, maxItems: 4, items: { type: "number" } },
            },
          },
        },
      },
    },
  },
  output_schema: { type: "object" },
  request_example: { instances: [{ features: [[1, 2, 3, 4], [5, 6, 7, 8]] }] },
  input_units: { temp: "C", pressure: null },
  limits: { max_batch: 16, max_body_bytes: 65536 },
  preprocessing: { stft: "offline" },
  output_semantics: { score_kind: "wafer_score" },
  registry_backend: "local" as const,
};

function makeSession(permissions: string[]): SessionSnapshot {
  return {
    status: "authenticated",
    epoch: 1,
    principal: {
      tenant_id: "tenant-a",
      user_id: "user-1",
      username: "governor",
      permissions,
    },
    expiresAtMs: Date.now() + 3600_000,
    identityLinks: null,
    identityDiscoveryError: null,
    lastInvalidationReason: null,
    lastLogoutOutcome: null,
  };
}

describe("FE-PR10 Model Governance Domain & API Client", () => {
  it("B5-V02/V08/V09/V10/V11/V12: checks permissions, model names, B4 handoff parsing, and binding digest resolution", () => {
    expect(hasModelApprovalPermission(makeSession(["ml.model.read"]))).toBe(false);
    expect(hasModelApprovalPermission(makeSession(["ml.model.read", "ml.model.approve"]))).toBe(true);
    expect(hasModelApprovalPermission(makeSession(["ml:model:approve"]))).toBe(true);

    expect(assertValidModelName("ebm-demo_model.v1")).toBe("ebm-demo_model.v1");
    expect(() => assertValidModelName("../escape")).toThrow();
    expect(() => assertValidModelName("has space")).toThrow();

    // Multi-line B4 RoleHandoffCard text parses cleanly
    const rawHandoff = [
      "handoff_role=Model Registry and Governance",
      `kind=model_binding binding_id=bind-ebm-1 registered_name=ebm-demo-model model_version=v1 manifest_digest=${DIGEST_A}`,
      "request_id=req-b4-1",
    ].join("\n");
    const parsed = parseModelBindingHandoff(rawHandoff);
    expect(parsed).toEqual({
      kind: "model_binding",
      binding_id: "bind-ebm-1",
      registered_name: "ebm-demo-model",
      model_version: "v1",
      manifest_digest: DIGEST_A,
      binding_digest: undefined,
    });

    // Rejects duplicate/malformed/truncated handoffs
    expect(parseModelBindingHandoff("kind=model_binding binding_id=bind-ebm-1 manifest_digest=abc")).toBeNull();
    expect(parseModelBindingHandoff("kind=model_binding binding_id=bind-ebm-1 extra=1")).toBeNull();

    // Handoff identity verification catches mismatch & separate binding_digest
    expect(verifyPastedModelBindingHandoff(parsed!, BASE_BINDING, null).matched).toBe(true);
    expect(
      verifyPastedModelBindingHandoff(
        { ...parsed!, manifest_digest: DIGEST_E },
        BASE_BINDING,
        null,
      ).matched,
    ).toBe(false);
    expect(
      verifyPastedModelBindingHandoff(
        { ...parsed!, binding_digest: DIGEST_B },
        BASE_BINDING,
        null,
      ).matched,
    ).toBe(false);
    expect(
      verifyPastedModelBindingHandoff(
        { ...parsed!, binding_digest: DIGEST_B },
        BASE_BINDING,
        DIGEST_B,
      ).matched,
    ).toBe(true);

    // Binding summary page uniqueness & exact binding_digest lookup (never assuming items[0])
    expect(isValidBindingSummaryPage([BASE_SUMMARY, { ...BASE_SUMMARY }])).toBe(false);
    const otherRow = { ...BASE_SUMMARY, binding_id: "bind-other", binding_digest: DIGEST_E };
    const matched = resolveVerifiedBindingDigestFromPage([otherRow, BASE_SUMMARY], BASE_BINDING);
    expect(matched).toEqual({ kind: "matched", summary: BASE_SUMMARY });
    expect(resolveVerifiedBindingDigestFromPage([otherRow], BASE_BINDING)).toEqual({
      kind: "not_on_page",
    });
    const mismatched = resolveVerifiedBindingDigestFromPage(
      [{ ...BASE_SUMMARY, manifest_digest: DIGEST_E }],
      BASE_BINDING,
    );
    expect(mismatched.kind).toBe("inconsistent");
  });

  it("B5-V13..V28: validates partial contracts, lineage projections, evaluation metrics, and dataset digest comparisons", () => {
    // Complete contract
    expect(
      isValidModelContract(
        {
          binding_id: "bind-ebm-1",
          manifest_digest: DIGEST_A,
          status: "complete",
          contract: BASE_TECH_CONTRACT,
          contract_digest: DIGEST_E,
          usage: { display_name: "EBM", purpose: "Scoring" },
          usage_revision: 1,
        },
        "bind-ebm-1",
        DIGEST_A,
      ),
    ).toBe(true);

    // Partial contract: verified technical contract with missing reviewed usage (status=incomplete)
    expect(
      isValidModelContract(
        {
          binding_id: "bind-ebm-1",
          manifest_digest: DIGEST_A,
          status: "incomplete",
          contract: BASE_TECH_CONTRACT,
          contract_digest: DIGEST_E,
          usage: null,
          usage_revision: null,
        },
        "bind-ebm-1",
        DIGEST_A,
      ),
    ).toBe(true);

    // Rejects contract claiming complete without usage or with mismatched binding/manifest
    expect(
      isValidModelContract(
        {
          binding_id: "bind-ebm-1",
          manifest_digest: DIGEST_A,
          status: "complete",
          contract: BASE_TECH_CONTRACT,
          contract_digest: DIGEST_E,
          usage: null,
          usage_revision: null,
        },
        "bind-ebm-1",
        DIGEST_A,
      ),
    ).toBe(false);
    expect(
      isValidModelContract(
        {
          binding_id: "bind-other",
          manifest_digest: DIGEST_A,
          status: "incomplete",
          contract: null,
          contract_digest: null,
          usage: null,
          usage_revision: null,
        },
        "bind-ebm-1",
        DIGEST_A,
      ),
    ).toBe(false);

    // Lineage: complete vs partial training-only vs incomplete empty
    const completeLineage = {
      binding_id: "bind-ebm-1",
      manifest_digest: DIGEST_A,
      run_id: "run-42",
      status: "complete" as const,
      training: {
        job_id: "train-job-1",
        attempt_id: "att-1",
        attempt_number: 1,
        spec_digest: DIGEST_E,
        recipe_id: "ebm_poc_replay_v1",
        recipe_version: "1.0.0",
      },
      dataset: {
        id: "ebm-ds",
        version: "v1",
        content_digest: DIGEST_C,
      },
    };
    expect(isValidModelLineage(completeLineage, "bind-ebm-1", DIGEST_A)).toBe(true);
    expect(
      isValidModelLineage(
        { ...completeLineage, status: "incomplete", dataset: null },
        "bind-ebm-1",
        DIGEST_A,
      ),
    ).toBe(true);
    expect(
      isValidModelLineage(
        { ...completeLineage, status: "incomplete", training: null, dataset: null },
        "bind-ebm-1",
        DIGEST_A,
      ),
    ).toBe(true);

    // Dataset digest comparison & null metric formatting (never 0)
    expect(compareEvaluationDatasetWithLineage(BASE_EVAL, completeLineage)).toBe("matched");
    expect(
      compareEvaluationDatasetWithLineage(BASE_EVAL, {
        ...completeLineage,
        dataset: { ...completeLineage.dataset, content_digest: DIGEST_E },
      }),
    ).toBe("mismatch");
    expect(
      compareEvaluationDatasetWithLineage(BASE_EVAL, {
        ...completeLineage,
        status: "incomplete",
        dataset: null,
      }),
    ).toBe("unavailable");
    expect(formatEvaluationMetricValue(null)).toBe("null (missing)");
    expect(formatEvaluationMetricValue(0)).toBe("0");
  });

  it("B5-V34/V35/V36/V40/V41/V48/V49: verifies approval POST headers (no Idempotency-Key), 201 validation, reconciliation, and B6 handoff", async () => {
    const capturedHeaders: Headers[] = [];
    let statusToReturn = 201;
    const runtime = createFrontendRuntime({
      origin: "http://127.0.0.1:8080",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/v1/identity/login")) {
          return new Response(
            JSON.stringify({ access_token: "tok-test", token_type: "bearer", expires_in: 3600 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/v1/identity/me")) {
          return new Response(
            JSON.stringify({
              tenant_id: "tenant-a",
              user_id: "user-1",
              username: "governor",
              permissions: ["ml.model.read", "ml.model.approve"],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        capturedHeaders.push(new Headers(init?.headers));
        return new Response(
          JSON.stringify({
            approval_id: "appr-201",
            tenant_id: "tenant-a",
            model_binding_id: "bind-ebm-1",
            evaluation_id: "eval-1",
            report_digest: DIGEST_D,
            binding_digest: DIGEST_B,
            environment: "staging",
            approver_id: "user-1",
          }),
          {
            status: statusToReturn,
            headers: { "Content-Type": "application/json", "X-Request-ID": "req-appr-1" },
          },
        );
      },
    });
    await runtime.sessionManager.login(
      { tenant_id: "tenant-a", username: "governor", password: "synthetic-password" },
      { requireDiscoveredIdentity: false },
    );
    const client = runtime.managementClient;

    const created = await client.approveModelBinding("bind-ebm-1", {
      evaluation_id: "eval-1",
      environment: "staging",
    });
    expect(created.status).toBe(201);
    expect(capturedHeaders[0]?.get("Idempotency-Key")).toBeNull();
    expect(
      isValidApprovalCreateResponse(created.data, {
        tenantId: "tenant-a",
        actorId: "user-1",
        bindingId: "bind-ebm-1",
        evaluationId: "eval-1",
        reportDigest: DIGEST_D,
        bindingDigest: DIGEST_B,
        environment: "staging",
      }),
    ).toBe(true);
    expect(
      isValidApprovalCreateResponse(
        { ...created.data, approver_id: "other-user" },
        {
          tenantId: "tenant-a",
          actorId: "user-1",
          bindingId: "bind-ebm-1",
          evaluationId: "eval-1",
          reportDigest: DIGEST_D,
          bindingDigest: DIGEST_B,
          environment: "staging",
        },
      ),
    ).toBe(false);

    // Non-201 status rejected as invalid_response
    statusToReturn = 202;
    await expect(
      client.approveModelBinding("bind-ebm-1", {
        evaluation_id: "eval-1",
        environment: "staging",
      }),
    ).rejects.toMatchObject({ kind: "invalid_response", status: 202 });

    // Reconciliation classification distinguishes preexisting vs new candidate without attribution
    const intent = {
      bindingId: "bind-ebm-1",
      evaluationId: "eval-1",
      reportDigest: DIGEST_D,
      bindingDigest: DIGEST_B,
      environment: "staging" as const,
      knownPreSubmissionApprovalIds: ["appr-1"],
    };
    expect(classifyApprovalReconciliationCandidate(BASE_APPROVAL, intent)).toBe("preexisting_match");
    expect(
      classifyApprovalReconciliationCandidate({ ...BASE_APPROVAL, approval_id: "appr-2" }, intent),
    ).toBe("new_candidate_match");
    expect(
      classifyApprovalReconciliationCandidate(
        { ...BASE_APPROVAL, approval_id: "appr-3", environment: "prod" },
        intent,
      ),
    ).toBe("not_matching");

    // Deployment handoff verification blocks mismatches & builds exact 3-ref bundle when valid
    const validBundle = verifyDeploymentHandoffBundle({
      binding: BASE_BINDING,
      bindingDigest: DIGEST_B,
      evaluation: BASE_EVAL,
      approval: BASE_APPROVAL,
    });
    expect(validBundle.ok).toBe(true);
    if (validBundle.ok) {
      expect(validBundle.resources.map((r) => r.kind)).toEqual([
        "model_binding",
        "evaluation_result",
        "approval_record",
      ]);
    }
    expect(
      verifyDeploymentHandoffBundle({
        binding: BASE_BINDING,
        bindingDigest: DIGEST_B,
        evaluation: { ...BASE_EVAL, report_digest: DIGEST_E },
        approval: BASE_APPROVAL,
      }).ok,
    ).toBe(false);
    runtime.dispose();
  });
});
