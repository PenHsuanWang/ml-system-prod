import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  buildSanitizedIntegrationSnippets,
  classifyPredictionRows,
  deriveTensorContractSummary,
  escapePosixSingleQuoted,
  formatByteLimit,
  formatTensorAxisSpecs,
  formatUtcTimestamp,
  inspectObservedSampleTensor,
} from "../src/features/portal/contractAnalysis";
import { IntegrationGuidePanel } from "../src/features/portal/IntegrationGuidePanel";
import { PredictionOutputView } from "../src/features/portal/PredictionOutputView";
import { captureEndpointIdentity } from "../src/shared/prediction/provenance";
import {
  EBM_PAD_ORDER,
  EBM_SIGNAL_ORDER,
  makeSyntheticEbmEndpointDetail,
  makeSyntheticMlpEndpointDetail,
} from "./portalFixtures";

describe("FE06-T03 / T06 / T08 & B1-F03..F05: Portal contract analysis, output classification, tensor bounds, and safe snippets", () => {
  it("B1-F05: derives fixed [7, 4, 9, 31] (7,812 elements) for EBM, distinguishes variable/unbounded axes, and flags irregular payloads", () => {
    const ebm = makeSyntheticEbmEndpointDetail();
    const summary = deriveTensorContractSummary(ebm);
    expect(summary).not.toBeNull();
    expect(summary?.fixedShape).toEqual([7, 4, 9, 31]);
    expect(summary?.elementsPerSample).toBe(7_812);
    expect(formatTensorAxisSpecs(summary!.axisSpecs)).toBe("[7, 4, 9, 31]");
    expect(summary?.observedInstanceCount).toBe(1);
    expect(summary?.observedFirstSample).toEqual({
      firstPathDimensions: [7, 4, 9, 31],
      uniform: true,
      truncatedCheck: false,
    });
    expect(summary?.signalOrder).toEqual([...EBM_SIGNAL_ORDER]);
    expect(summary?.padOrder).toEqual([...EBM_PAD_ORDER]);
    expect(summary?.maxBatch).toBe(16);

    // Scalar MLP contract returns null
    const mlp = makeSyntheticMlpEndpointDetail();
    expect(deriveTensorContractSummary(mlp)).toBeNull();

    // Variable & maxItems-only axes must NEVER be treated as fixed dimensions
    const variableDetail = makeSyntheticEbmEndpointDetail({
      contract: {
        ...ebm.contract!,
        input_schema: {
          type: "object",
          properties: {
            instances: {
              type: "array",
              minItems: 1,
              maxItems: 8,
              items: {
                type: "object",
                properties: {
                  features: {
                    type: "array",
                    minItems: 1,
                    maxItems: 7,
                    items: {
                      type: "array",
                      maxItems: 4, // maxItems without minItems is NOT fixed!
                      items: {
                        type: "array", // unbounded axis -> unknown
                        items: { type: "number" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const varSummary = deriveTensorContractSummary(variableDetail, {
      instances: [{ features: [[[1, 2], [3, 4]]] }],
    });
    expect(varSummary).not.toBeNull();
    expect(varSummary?.fixedShape).toBeNull();
    expect(varSummary?.elementsPerSample).toBeNull();
    expect(varSummary?.axisSpecs).toEqual([
      { kind: "range", min: 1, max: 7 },
      { kind: "range", min: null, max: 4 },
      { kind: "unknown" },
    ]);
    expect(formatTensorAxisSpecs(varSummary!.axisSpecs)).toBe("[1..7, <=4, unknown]");

    // Irregular / ragged nested array must be detected as uniform=false
    const ragged = inspectObservedSampleTensor([
      [1, 2, 3],
      [4, 5],
    ]);
    expect(ragged).toEqual({
      firstPathDimensions: [2, 3],
      uniform: false,
      truncatedCheck: false,
    });

    // Mixed nesting depth (scalar where sibling has array) -> uniform=false
    const mixedDepth = inspectObservedSampleTensor([[1, 2], 3]);
    expect(mixedDepth?.uniform).toBe(false);
  });

  it("B1-F04 / R03: classifies EBM/MLP only with trustworthy contract semantics, never treats schema version '1' alone as MLP, and preserves execution identity across generation changes", () => {
    // EBM contract with explicit score_kind AND missing score_kind
    const ebmRows = classifyPredictionRows(
      [
        {
          mu: 0.42,
          sigma: 0.13,
          raw_nn_score: 0.55,
          score_kind: "uncalibrated_latent_mean_plus_std",
          latent: [0.1, 0.2, 0.3, 0.4],
        },
        {
          mu: 0.11,
          sigma: 0.05,
          raw_nn_score: 0.16,
          latent: [0.5, 0.6],
        },
      ],
      { outputSchemaVersion: "ebm-neural-output-v1", inputSchemaVersion: "ebm-spectrogram-input-v1" },
    );
    expect(ebmRows[0]).toMatchObject({
      kind: "ebm",
      score_kind: "uncalibrated_latent_mean_plus_std",
    });
    expect(ebmRows[1]).toMatchObject({
      kind: "ebm",
      score_kind: null, // never synthesized!
    });

    // Real MLP contract (explicit uncalibrated_softmax semantics) with missing score_kind -> null, never fabricated
    const mlpRows = classifyPredictionRows(
      [{ class_id: 1, label: "positive", score: 0.78 }],
      {
        outputSchemaVersion: "1",
        inputSchemaVersion: "1",
        outputSemantics: { score_kind: "uncalibrated_softmax", labels: ["negative", "positive"] },
      },
    );
    expect(mlpRows[0]).toEqual({
      kind: "mlp",
      index: 0,
      class_id: 1,
      label: "positive",
      score: 0.78,
      score_kind: null,
    });

    // R03: Generic schema version "1" ALONE (without MLP output semantics) MUST stay generic!
    const genericV1NoSemantics = classifyPredictionRows(
      [{ class_id: 1, label: "positive", score: 0.78 }],
      { outputSchemaVersion: "1", inputSchemaVersion: "1", outputSemantics: null },
    );
    expect(genericV1NoSemantics[0]?.kind).toBe("generic");

    const genericV1DifferentSemantics = classifyPredictionRows(
      [{ class_id: 1, label: "positive", score: 0.78 }],
      {
        outputSchemaVersion: "1",
        inputSchemaVersion: "1",
        outputSemantics: { score_kind: "custom_regression_head" },
      },
    );
    expect(genericV1DifferentSemantics[0]?.kind).toBe("generic");

    // Unrelated workload returning similar keys (`mu`/`sigma`/`latent` or `class_id`/`label`/`score`) stays generic!
    const unrelatedRows = classifyPredictionRows(
      [
        { mu: 1.0, sigma: 0.2, raw_nn_score: 1.2, latent: [0.1] },
        { class_id: 0, label: "ok", score: 0.9 },
      ],
      { outputSchemaVersion: "custom-telemetry-v2", inputSchemaVersion: "custom-v2" },
    );
    expect(unrelatedRows[0]?.kind).toBe("generic");
    expect(unrelatedRows[1]?.kind).toBe("generic");

    // Without any contract context, rows default safely to generic
    expect(classifyPredictionRows([{ class_id: 1, label: "positive", score: 0.5 }])[0]?.kind).toBe(
      "generic",
    );

    // Rendered PredictionOutputView binds to execution.executionContractContext (not live detail)
    // and shows "not reported" when score_kind is absent
    const ebm = makeSyntheticEbmEndpointDetail();
    const html = renderToStaticMarkup(
      createElement(PredictionOutputView, {
        staleState: "fresh",
        execution: {
          endpointId: ebm.endpoint_id,
          discoveredAtSubmit: captureEndpointIdentity(ebm),
          executionContractContext: {
            outputSchemaVersion: ebm.contract?.output_schema_version ?? null,
            inputSchemaVersion: ebm.contract?.input_schema_version ?? null,
            outputSemantics: ebm.contract?.output_semantics ?? null,
          },
          httpStatus: 200,
          requestId: "req-no-sk",
          provenanceComparison: { matched: true, diffs: [] },
          result: {
            request_id: "req-no-sk",
            predictions: [
              { mu: 0.2, sigma: 0.04, raw_nn_score: 0.24, latent: [0.1, 0.2] } as never,
            ],
            provenance: {
              endpoint_id: ebm.endpoint_id,
              deployment_id: ebm.deployment_id,
              generation: ebm.generation,
              registered_model: ebm.registered_model,
              model_version: ebm.model_version,
              input_schema_version: "ebm-spectrogram-input-v1",
              spec_digest: "e".repeat(64),
              manifest_digest: ebm.manifest_digest,
              pod_uid: "",
            },
          },
        },
      }),
    );
    expect(html).toContain("not reported");
    expect(html).not.toContain("<code>uncalibrated_latent_mean_plus_std</code>");

    // R03: Mismatched generation execution whose executionContractContext has no trusted
    // outputSemantics renders via generic fallback (never misinterpreting schema version "1" as MLP)
    const mlp = makeSyntheticMlpEndpointDetail();
    const mismatchedHtml = renderToStaticMarkup(
      createElement(PredictionOutputView, {
        staleState: "awaiting_review",
        execution: {
          endpointId: mlp.endpoint_id,
          discoveredAtSubmit: captureEndpointIdentity(mlp),
          executionContractContext: {
            outputSchemaVersion: null,
            inputSchemaVersion: "1",
            outputSemantics: null,
          },
          httpStatus: 200,
          requestId: "req-gen-shift-generic",
          provenanceComparison: {
            matched: false,
            diffs: [{ field: "generation", discovered: 1, executed: 2 }],
          },
          result: {
            request_id: "req-gen-shift-generic",
            predictions: [{ class_id: 1, label: "positive", score: 0.82, score_kind: "custom_v2_score" }],
            provenance: {
              endpoint_id: mlp.endpoint_id,
              deployment_id: "dep-mlp-002",
              generation: 2,
              registered_model: mlp.registered_model,
              model_version: "4",
              input_schema_version: "1",
              spec_digest: "e".repeat(64),
              manifest_digest: "f".repeat(64),
              pod_uid: "",
            },
          },
        },
      }),
    );
    expect(mismatchedHtml).toContain('data-testid="generic-output-0"');
    expect(mismatchedHtml).not.toContain('data-testid="mlp-output-0"');
    expect(mismatchedHtml).toContain("custom_v2_score");
  });

  it("B1-F03: disables runnable snippets for incomplete contracts and safely escapes apostrophes & shell metacharacters in complete contracts", () => {
    const mlp = makeSyntheticMlpEndpointDetail();
    const mlpSnippets = buildSanitizedIntegrationSnippets(mlp);
    expect(mlpSnippets.canGenerateRunnableExample).toBe(true);
    expect(mlpSnippets.predictPath).toBe("/gateway/api/v1/prediction/predict");
    expect(mlpSnippets.usesFilePayloadReference).toBe(false);
    expect(mlpSnippets.curlExample).toContain("<PLATFORM_ORIGIN>/gateway/api/v1/prediction/predict");
    expect(mlpSnippets.curlExample).toContain("Bearer <ACCESS_TOKEN>");
    expect(mlpSnippets.curlExample).toContain("--data-raw '");
    expect(mlpSnippets.curlExample).not.toContain("http://127.0.0.1");
    expect(mlpSnippets.curlExample).not.toContain("serving:8");

    // Request example containing apostrophes and shell metacharacters is escaped safely
    const trickyMlp = makeSyntheticMlpEndpointDetail({
      request_example: {
        endpoint_id: "synthetic-mlp",
        schema_version: "1",
        instances: [{ features: { sensor_a: 0.1, sensor_b: 0.2 }, note: "O'Reilly $(whoami) `id`" }],
      },
    });
    const trickySnippets = buildSanitizedIntegrationSnippets(trickyMlp);
    expect(trickySnippets.canGenerateRunnableExample).toBe(true);
    expect(escapePosixSingleQuoted("a'b")).toBe("'a'\\''b'");
    expect(trickySnippets.curlExample).toContain("O'\\''Reilly $(whoami) `id`");

    // Large EBM payload switches to @request.json file reference
    const ebm = makeSyntheticEbmEndpointDetail();
    const ebmSnippets = buildSanitizedIntegrationSnippets(ebm);
    expect(ebmSnippets.canGenerateRunnableExample).toBe(true);
    expect(ebmSnippets.usesFilePayloadReference).toBe(true);
    expect(ebmSnippets.curlExample).toContain("--data-binary @request.json");
    expect(ebmSnippets.requestExampleJson).toContain("ebm-spectrogram-input-v1");

    // Incomplete legacy contract produces ZERO fabricated runnable examples
    const incomplete = makeSyntheticMlpEndpointDetail({
      endpoint_id: "legacy-incomplete",
      contract_status: "incomplete",
      contract: null,
      request_example: null,
      contract_digest: null,
    });
    const incSnippets = buildSanitizedIntegrationSnippets(incomplete);
    expect(incSnippets.canGenerateRunnableExample).toBe(false);
    expect(incSnippets.curlExample).toBeNull();
    expect(incSnippets.fetchExample).toBeNull();
    expect(incSnippets.requestExampleJson).toBeNull();

    const incompleteGuideHtml = renderToStaticMarkup(
      createElement(IntegrationGuidePanel, { detail: incomplete }),
    );
    expect(incompleteGuideHtml).toContain('data-testid="integration-incomplete-contract-notice"');
    expect(incompleteGuideHtml).toContain("bootstrap/prediction_contract_cli.py");
    expect(incompleteGuideHtml).not.toContain('data-testid="integration-curl-example"');
    expect(incompleteGuideHtml).not.toContain('data-testid="integration-fetch-example"');
  });

  it("formats UTC timestamps and byte limits deterministically", () => {
    expect(formatUtcTimestamp(1_700_000_000)).toBe("2023-11-14T22:13:20.000Z");
    expect(formatUtcTimestamp(null)).toBe("unspecified");
    expect(formatByteLimit(8_388_608)).toBe("8 MiB (8,388,608 bytes)");
    expect(formatByteLimit(65_536)).toBe("64 KiB (65,536 bytes)");
    expect(formatByteLimit(512)).toBe("512 bytes");
  });
});
