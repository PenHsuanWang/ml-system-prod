import { describe, expect, it } from "vitest";

import {
  buildSanitizedIntegrationSnippets,
  classifyPredictionRows,
  deriveTensorContractSummary,
  formatByteLimit,
  formatUtcTimestamp,
} from "../src/features/portal/contractAnalysis";
import {
  EBM_PAD_ORDER,
  EBM_SIGNAL_ORDER,
  makeSyntheticEbmEndpointDetail,
  makeSyntheticMlpEndpointDetail,
} from "./portalFixtures";

describe("FE06-T03 / T06 / T08: Portal contract analysis, output classification, and sanitized integration snippets", () => {
  it("derives [7, 4, 9, 31] (7,812 elements) tensor summary dynamically from EBM contract and returns null for scalar MLP", () => {
    const ebm = makeSyntheticEbmEndpointDetail();
    const summary = deriveTensorContractSummary(ebm);
    expect(summary).not.toBeNull();
    expect(summary?.expectedDimensions).toEqual([7, 4, 9, 31]);
    expect(summary?.elementsPerSample).toBe(7_812);
    expect(summary?.observedInstanceCount).toBe(1);
    expect(summary?.observedSampleDimensions).toEqual([7, 4, 9, 31]);
    expect(summary?.signalOrder).toEqual([...EBM_SIGNAL_ORDER]);
    expect(summary?.padOrder).toEqual([...EBM_PAD_ORDER]);
    expect(summary?.maxBatch).toBe(16);

    const mlp = makeSyntheticMlpEndpointDetail();
    expect(deriveTensorContractSummary(mlp)).toBeNull();
  });

  it("classifies EBM, MLP, and generic prediction rows accurately without fabricating fields", () => {
    const rows = classifyPredictionRows([
      {
        mu: 0.42,
        sigma: 0.13,
        raw_nn_score: 0.55,
        score_kind: "uncalibrated_latent_mean_plus_std",
        latent: [0.1, 0.2, 0.3, 0.4],
      },
      {
        class_id: 1,
        label: "positive",
        score: 0.78,
        score_kind: "uncalibrated_softmax",
      },
      {
        custom_metric: 42.5,
        tag: "synthetic",
      },
    ]);

    expect(rows[0]).toMatchObject({
      kind: "ebm",
      mu: 0.42,
      sigma: 0.13,
      raw_nn_score: 0.55,
      score_kind: "uncalibrated_latent_mean_plus_std",
      latent: [0.1, 0.2, 0.3, 0.4],
    });
    expect(rows[1]).toMatchObject({
      kind: "mlp",
      class_id: 1,
      label: "positive",
      score: 0.78,
      score_kind: "uncalibrated_softmax",
    });
    expect(rows[2]).toEqual({
      kind: "generic",
      index: 2,
      fields: [
        ["custom_metric", 42.5],
        ["tag", "synthetic"],
      ],
    });
  });

  it("builds sanitized integration snippets with placeholders only and switches large EBM payloads to @request.json", () => {
    const mlp = makeSyntheticMlpEndpointDetail();
    const mlpSnippets = buildSanitizedIntegrationSnippets(mlp);
    expect(mlpSnippets.predictPath).toBe("/gateway/api/v1/prediction/predict");
    expect(mlpSnippets.usesFilePayloadReference).toBe(false);
    expect(mlpSnippets.curlExample).toContain("<PLATFORM_ORIGIN>/gateway/api/v1/prediction/predict");
    expect(mlpSnippets.curlExample).toContain("Bearer <ACCESS_TOKEN>");
    expect(mlpSnippets.curlExample).toContain("synthetic-mlp");
    expect(mlpSnippets.curlExample).not.toContain("http://127.0.0.1");
    expect(mlpSnippets.curlExample).not.toContain("serving:8");

    const ebm = makeSyntheticEbmEndpointDetail();
    const ebmSnippets = buildSanitizedIntegrationSnippets(ebm);
    expect(ebmSnippets.usesFilePayloadReference).toBe(true);
    expect(ebmSnippets.curlExample).toContain("--data-binary @request.json");
    expect(ebmSnippets.requestExampleJson).toContain("ebm-spectrogram-input-v1");

    const incomplete = makeSyntheticMlpEndpointDetail({
      endpoint_id: "legacy-incomplete",
      contract_status: "incomplete",
      contract: null,
      request_example: null,
      contract_digest: null,
    });
    const incSnippets = buildSanitizedIntegrationSnippets(incomplete);
    expect(incSnippets.requestExampleJson).toBeNull();
    expect(incSnippets.curlExample).toContain("Publish a complete technical contract first");
  });

  it("formats UTC timestamps and byte limits deterministically", () => {
    expect(formatUtcTimestamp(1_700_000_000)).toBe("2023-11-14T22:13:20.000Z");
    expect(formatUtcTimestamp(null)).toBe("unspecified");
    expect(formatByteLimit(8_388_608)).toBe("8 MiB (8,388,608 bytes)");
    expect(formatByteLimit(65_536)).toBe("64 KiB (65,536 bytes)");
    expect(formatByteLimit(512)).toBe("512 bytes");
  });
});
