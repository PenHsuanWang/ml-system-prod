import type { ValidateFunction } from "ajv/dist/2020";
import { describe, expect, it } from "vitest";

import type { EndpointDetail, PredictionProvenance } from "../src/api/prediction/client";
import {
  captureEndpointIdentity,
  compareProvenanceWithDiscovery,
} from "../src/shared/prediction/provenance";
import {
  analyzeBasicFormSchema,
  appendDraftInstance,
  assertSafeRuntimeSchema,
  createPredictionDraftFromExample,
  evaluatePredictionDraft,
  measureUtf8Bytes,
  PredictionSchemaCache,
  preparePredictionContract,
  removeDraftInstance,
  SchemaSecurityError,
  selectEnumOptionByIndex,
  updateDraftFromRawText,
  updateDraftInstanceField,
} from "../src/shared/schema/predictionSchema";

// Actual emitted Pydantic v2 JSON Schema from `PredictionRequest.model_json_schema()`.
const ACTUAL_MLP_SCHEMA: Record<string, unknown> = {
  $defs: {
    Features: {
      additionalProperties: false,
      properties: {
        sensor_a: {
          description: "First finite sensor value, in [-100, 100].",
          maximum: 100,
          minimum: -100,
          title: "Sensor A",
          type: "number",
        },
        sensor_b: {
          description: "Second finite sensor value, in [-100, 100].",
          maximum: 100,
          minimum: -100,
          title: "Sensor B",
          type: "number",
        },
      },
      required: ["sensor_a", "sensor_b"],
      title: "Features",
      type: "object",
    },
    Instance: {
      additionalProperties: false,
      properties: {
        features: {
          $ref: "#/$defs/Features",
          description: "Named sensor values for one MLP sample.",
        },
      },
      required: ["features"],
      title: "Instance",
      type: "object",
    },
  },
  additionalProperties: false,
  properties: {
    schema_version: {
      const: "1",
      default: "1",
      description: "MLP input contract version.",
      title: "Schema Version",
      type: "string",
    },
    endpoint_id: {
      description: "Deployed logical endpoint assigned to your tenant.",
      pattern: "^[a-z][a-z0-9-]{0,63}$",
      title: "Endpoint Id",
      type: "string",
    },
    instances: {
      description: "Batch of 1–128 instances in response order.",
      items: { $ref: "#/$defs/Instance" },
      maxItems: 128,
      minItems: 1,
      title: "Instances",
      type: "array",
    },
  },
  required: ["endpoint_id", "instances"],
  title: "PredictionRequest",
  type: "object",
};

// Actual emitted Pydantic v2 JSON Schema from `EBMPredictionRequest.model_json_schema()`.
const ACTUAL_EBM_SCHEMA: Record<string, unknown> = {
  $defs: {
    EBMInstance: {
      additionalProperties: false,
      properties: {
        features: {
          items: {
            items: {
              items: {
                items: { type: "number" },
                maxItems: 31,
                minItems: 31,
                type: "array",
              },
              maxItems: 9,
              minItems: 9,
              type: "array",
            },
            maxItems: 4,
            minItems: 4,
            type: "array",
          },
          maxItems: 7,
          minItems: 7,
          title: "Features",
          type: "array",
        },
      },
      required: ["features"],
      title: "EBMInstance",
      type: "object",
    },
  },
  additionalProperties: false,
  properties: {
    schema_version: { const: "ebm-spectrogram-input-v1", type: "string" },
    endpoint_id: { pattern: "^[a-z][a-z0-9-]{0,63}$", type: "string" },
    signal_order: { items: { type: "string" }, maxItems: 7, minItems: 7, type: "array" },
    pad_order: { items: { type: "string" }, maxItems: 4, minItems: 4, type: "array" },
    instances: {
      items: { $ref: "#/$defs/EBMInstance" },
      maxItems: 16,
      minItems: 1,
      type: "array",
    },
  },
  required: ["endpoint_id", "instances", "pad_order", "schema_version", "signal_order"],
  title: "EBMPredictionRequest",
  type: "object",
};

describe("FE03-V19 to V24: Runtime JSON Schema validator, basic form, shared draft, and UTF-8 limits", () => {
  it("compiles actual MLP schema, enables basic structured form, validates constraints, and blocks silent coercion (FE03-V19 / V20 / V23)", () => {
    const prepared = preparePredictionContract(ACTUAL_MLP_SCHEMA, "synthetic-mlp", "1");
    expect(prepared.supported).toBe(true);
    if (!prepared.supported) return;

    expect(prepared.form.supported).toBe(true);
    if (!prepared.form.supported) return;
    expect(prepared.form.instanceWrapperKey).toBe("features");
    expect(prepared.form.itemFields.map((f) => f.name)).toEqual(["sensor_a", "sensor_b"]);
    expect(prepared.form.itemFields[0]?.minimum).toBe(-100);
    expect(prepared.form.itemFields[0]?.maximum).toBe(100);

    // Valid example passes
    const draft = createPredictionDraftFromExample({
      endpoint_id: "synthetic-mlp",
      schema_version: "1",
      instances: [{ features: { sensor_a: 0.2, sensor_b: -0.1 } }],
    });
    const ok = evaluatePredictionDraft(draft, prepared);
    expect(ok.canSubmit).toBe(true);
    expect(ok.schemaValid).toBe(true);
    expect(ok.validationErrors).toEqual([]);

    // Structured edit updates shared draft without losing data
    const edited = updateDraftInstanceField(draft, 0, "features", "sensor_a", 42.5);
    expect(JSON.parse(edited.rawText).instances[0].features.sensor_a).toBe(42.5);
    expect(evaluatePredictionDraft(edited, prepared).canSubmit).toBe(true);

    // Out-of-range value rejected
    const outOfRange = updateDraftInstanceField(draft, 0, "features", "sensor_a", 150);
    const badRange = evaluatePredictionDraft(outOfRange, prepared);
    expect(badRange.canSubmit).toBe(false);
    expect(badRange.schemaValid).toBe(false);

    // Numeric string is NOT silently coerced into a number
    const stringNumber = updateDraftInstanceField(draft, 0, "features", "sensor_a", "0.5");
    expect(evaluatePredictionDraft(stringNumber, prepared).canSubmit).toBe(false);

    // Wrong endpoint_id rejected even when schema pattern matches
    const wrongEndpoint = updateDraftFromRawText(
      JSON.stringify({
        endpoint_id: "other-endpoint",
        schema_version: "1",
        instances: [{ features: { sensor_a: 0.2, sensor_b: -0.1 } }],
      }),
    );
    const mismatch = evaluatePredictionDraft(wrongEndpoint, prepared);
    expect(mismatch.endpointIdentityMismatch).toBe(true);
    expect(mismatch.canSubmit).toBe(false);

    // Add & remove instance helpers
    const two = appendDraftInstance(draft, { features: { sensor_a: 1, sensor_b: 2 } });
    expect((two.parsedValue as { instances: unknown[] }).instances).toHaveLength(2);
    const backToOne = removeDraftInstance(two, 1);
    expect((backToOne.parsedValue as { instances: unknown[] }).instances).toHaveLength(1);
  });

  it("compiles actual EBM [7,4,9,31] schema, falls back safely to raw JSON editor, and preserves nested array round-trip (FE03-V21 / V22)", () => {
    const prepared = preparePredictionContract(
      ACTUAL_EBM_SCHEMA,
      "synthetic-ebm",
      "ebm-spectrogram-input-v1",
    );
    expect(prepared.supported).toBe(true);
    if (!prepared.supported) return;

    // EBM 4D tensor is NOT supported by the basic structured form -> explicit raw JSON fallback
    expect(prepared.form.supported).toBe(false);

    const makeSpectrogram = (tLen: number) =>
      Array.from({ length: 7 }, (_, s) =>
        Array.from({ length: 4 }, (_, p) =>
          Array.from({ length: 9 }, (_, f) =>
            Array.from({ length: tLen }, (_, t) => s + p * 0.1 + f * 0.01 + t * 0.001),
          ),
        ),
      );

    const validEbm = createPredictionDraftFromExample({
      endpoint_id: "synthetic-ebm",
      schema_version: "ebm-spectrogram-input-v1",
      signal_order: ["S1", "S2", "S3", "S4", "S5", "S6", "S7"],
      pad_order: ["P1", "P2", "P3", "P4"],
      instances: [{ features: makeSpectrogram(31) }],
    });
    const evalOk = evaluatePredictionDraft(validEbm, prepared);
    expect(evalOk.canSubmit).toBe(true);
    expect(evalOk.schemaValid).toBe(true);

    // Round-trip preserves nested array values & ordering exactly
    const reparsed = JSON.parse(evalOk.serializedBody!);
    expect(reparsed.instances[0].features[6][3][8][30]).toBeCloseTo(6 + 0.3 + 0.08 + 0.03, 6);

    // Wrong inner dimension (30 instead of 31) rejected
    const badEbm = createPredictionDraftFromExample({
      endpoint_id: "synthetic-ebm",
      schema_version: "ebm-spectrogram-input-v1",
      signal_order: ["S1", "S2", "S3", "S4", "S5", "S6", "S7"],
      pad_order: ["P1", "P2", "P3", "P4"],
      instances: [{ features: makeSpectrogram(30) }],
    });
    expect(evaluatePredictionDraft(badEbm, prepared).canSubmit).toBe(false);
  });

  it("enforces schema security rules (external $ref, $dynamicRef, remote $id, unsupported dialect, cycles, depth) (FE03-V22)", () => {
    expect(() =>
      assertSafeRuntimeSchema({ type: "object", properties: { a: { $ref: "https://evil.example/a.json" } } }),
    ).toThrow(SchemaSecurityError);

    expect(() =>
      assertSafeRuntimeSchema({ type: "object", $dynamicRef: "#meta" }),
    ).toThrow(SchemaSecurityError);

    expect(() =>
      assertSafeRuntimeSchema({ $id: "https://evil.example/root", type: "object" }),
    ).toThrow(SchemaSecurityError);

    expect(() =>
      assertSafeRuntimeSchema({ $schema: "https://unknown.example/custom-dialect", type: "object" }),
    ).toThrow(SchemaSecurityError);

    // Circular local $ref fails closed
    const circular: Record<string, unknown> = {
      $defs: { Node: { $ref: "#/$defs/Node" } },
      $ref: "#/$defs/Node",
    };
    expect(() => analyzeBasicFormSchema(circular)).toThrow(SchemaSecurityError);

    // Oversized schema rejected
    const huge = { type: "object", description: "a".repeat(300_000) };
    expect(preparePredictionContract(huge, "ep-1", "1").supported).toBe(false);
  });

  it("enforces exact UTF-8 byte limits (ASCII vs multibyte Unicode) and blocks invalid JSON without stale state (FE03-V20 / V24)", () => {
    const emoji = "🧪";
    expect(emoji.length).toBe(2); // UTF-16 code units
    expect(measureUtf8Bytes(emoji)).toBe(4); // UTF-8 bytes

    const simpleSchema = {
      type: "object",
      properties: {
        endpoint_id: { type: "string" },
        instances: {
          type: "array",
          minItems: 1,
          items: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
        },
      },
      required: ["endpoint_id", "instances"],
    };

    const payloadObj = { endpoint_id: "ep-1", instances: [{ note: "🧪🧪🧪🧪🧪" }] };
    const exactBytes = measureUtf8Bytes(JSON.stringify(payloadObj));

    // At exact boundary -> allowed
    const atLimit = preparePredictionContract(simpleSchema, "ep-1", null, exactBytes);
    const draft = createPredictionDraftFromExample(payloadObj);
    const okEval = evaluatePredictionDraft(draft, atLimit);
    expect(okEval.byteLength).toBe(exactBytes);
    expect(okEval.exceedsByteLimit).toBe(false);
    expect(okEval.canSubmit).toBe(true);

    // 1 byte over limit -> rejected (never truncated!)
    const underLimit = preparePredictionContract(simpleSchema, "ep-1", null, exactBytes - 1);
    const overEval = evaluatePredictionDraft(draft, underLimit);
    expect(overEval.exceedsByteLimit).toBe(true);
    expect(overEval.canSubmit).toBe(false);
    expect(overEval.serializedBody).toBe(JSON.stringify(payloadObj));

    // Invalid raw JSON clears parsedValue so form never shows stale values
    const invalidDraft = updateDraftFromRawText("{ invalid json");
    expect(invalidDraft.parsedValue).toBeNull();
    expect(invalidDraft.parseError).not.toBeNull();
    const invalidEval = evaluatePredictionDraft(invalidDraft, atLimit);
    expect(invalidEval.validJson).toBe(false);
    expect(invalidEval.canSubmit).toBe(false);
  });

  it("disables automatic editing on incomplete contracts and detects provenance mismatches without fabricating spec_digest (FE03-V17 / V28)", () => {
    const cache = new PredictionSchemaCache(4);
    const incompleteDetail: EndpointDetail = {
      endpoint_id: "legacy-ep",
      display_name: "Legacy",
      purpose: null,
      registered_model: "legacy-model",
      model_version: "1",
      generation: 1,
      route_revision: 1,
      route_state: "active",
      readiness: "unknown",
      contract_status: "incomplete",
      input_schema_version: null,
      detail_url: "/gateway/api/v1/prediction/endpoints/legacy-ep",
      observed_at: 1700000000,
      deployment_id: "dep-1",
      model_binding_id: "bind-1",
      request_example: null,
      manifest_digest: "a".repeat(64),
      contract_digest: null,
      usage_revision: null,
      usage: null,
      contract: null,
      predict_url: "/gateway/api/v1/prediction/predict",
    };

    const prep = cache.getOrPrepare(incompleteDetail);
    expect(prep.supported).toBe(false);
    if (!prep.supported) {
      expect(prep.code).toBe("INCOMPLETE_CONTRACT");
    }

    const captured = captureEndpointIdentity(incompleteDetail);
    expect("spec_digest" in captured).toBe(false);

    const matchingProv: PredictionProvenance = {
      endpoint_id: "legacy-ep",
      deployment_id: "dep-1",
      generation: 1,
      registered_model: "legacy-model",
      model_version: "1",
      input_schema_version: "1",
      spec_digest: "b".repeat(64),
      manifest_digest: "a".repeat(64),
      pod_uid: "",
    };
    expect(compareProvenanceWithDiscovery(captured, matchingProv).matched).toBe(true);

    const changedProv: PredictionProvenance = {
      ...matchingProv,
      generation: 2,
      model_version: "2",
    };
    const cmp = compareProvenanceWithDiscovery(captured, changedProv);
    expect(cmp.matched).toBe(false);
    expect(cmp.diffs.map((d) => d.field)).toEqual(["generation", "model_version"]);
    cache.clear();
  });

  it("rejects unsupported validation keywords, unsupported format keywords, nested circular/pathological $ref graphs, and skips Ajv on oversized or non-finite payloads (F05-A / F05-B)", () => {
    // Unknown validation keyword fails closed instead of being silently ignored
    const unknownKw = preparePredictionContract(
      {
        type: "object",
        properties: {
          endpoint_id: { type: "string" },
          instances: { type: "array", customConstraint: "strict-only" },
        },
      },
      "ep-1",
      null,
    );
    expect(unknownKw.supported).toBe(false);
    if (!unknownKw.supported) {
      expect(unknownKw.code).toBe("UNSUPPORTED_SCHEMA_KEYWORD");
    }

    // Unsupported format keyword fails closed
    const withFormat = preparePredictionContract(
      {
        type: "object",
        properties: {
          endpoint_id: { type: "string" },
          timestamp: { type: "string", format: "date-time" },
        },
      },
      "ep-1",
      null,
    );
    expect(withFormat.supported).toBe(false);
    if (!withFormat.supported) {
      expect(withFormat.code).toBe("UNSUPPORTED_FORMAT_KEYWORD");
    }

    // Recursive nested property $ref cycle caught across full schema BEFORE Ajv compiles
    const recursiveGraph = {
      $defs: {
        Node: {
          type: "object",
          properties: {
            next: { $ref: "#/$defs/Node" },
          },
        },
      },
      type: "object",
      properties: {
        root: { $ref: "#/$defs/Node" },
      },
    };
    const recRes = preparePredictionContract(recursiveGraph, "ep-1", null);
    expect(recRes.supported).toBe(false);
    if (!recRes.supported) {
      expect(recRes.code).toBe("CIRCULAR_SCHEMA_REF");
    }

    // Exponential diamond $ref expansion bomb rejected upfront
    const diamondDefs: Record<string, unknown> = {
      L0: { type: "number" },
    };
    for (let i = 1; i <= 13; i += 1) {
      diamondDefs[`L${i}`] = {
        type: "object",
        properties: {
          left: { $ref: `#/$defs/L${i - 1}` },
          right: { $ref: `#/$defs/L${i - 1}` },
        },
      };
    }
    const diamondRes = preparePredictionContract(
      { $defs: diamondDefs, $ref: "#/$defs/L13" },
      "ep-1",
      null,
    );
    expect(diamondRes.supported).toBe(false);
    if (!diamondRes.supported) {
      expect(diamondRes.code).toBe("REF_EXPANSION_EXCEEDED");
    }

    // F05-A: Unreviewed patterns (including overlapping variable-length character classes and ReDoS),
    // expensive O(n^2) uniqueItems, and unused combinators are rejected fail-closed;
    // only explicitly reviewed backend DTO patterns (`^[a-z][a-z0-9-]{0,63}$`) are permitted.
    for (const unsafePattern of [
      "^[a-z]{0,10}[a-z]{0,10}$",
      "^[a-z0-9-]{1,32}[a-z]{1,32}$",
      "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$",
      "(a+)+$",
      ".*foo.*",
      `^[a-z]{0,${"9".repeat(130)}}$`,
    ]) {
      const badPat = preparePredictionContract(
        {
          type: "object",
          properties: {
            endpoint_id: { type: "string", pattern: unsafePattern },
          },
        },
        "ep-1",
        null,
      );
      expect(badPat.supported).toBe(false);
      if (!badPat.supported) {
        expect(badPat.code).toBe("UNSAFE_SCHEMA_PATTERN");
      }
    }

    const withUniqueItems = preparePredictionContract(
      {
        type: "object",
        properties: {
          endpoint_id: { type: "string" },
          instances: { type: "array", items: { type: "number" }, uniqueItems: true },
        },
      },
      "ep-1",
      null,
    );
    expect(withUniqueItems.supported).toBe(false);
    if (!withUniqueItems.supported) {
      expect(withUniqueItems.code).toBe("UNSUPPORTED_SCHEMA_KEYWORD");
    }

    const withAnyOf = preparePredictionContract(
      {
        type: "object",
        properties: {
          endpoint_id: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
      "ep-1",
      null,
    );
    expect(withAnyOf.supported).toBe(false);
    if (!withAnyOf.supported) {
      expect(withAnyOf.code).toBe("UNSUPPORTED_SCHEMA_KEYWORD");
    }

    // Over-limit payload MUST NOT invoke compiled Ajv validator
    let validatorInvocations = 0;
    const spyValidate = Object.assign(
      () => {
        validatorInvocations += 1;
        return true;
      },
      { errors: null },
    ) as unknown as ValidateFunction;
    const fakePrepared = {
      supported: true as const,
      validate: spyValidate,
      form: { supported: false as const, reason: "raw" },
      maxBodyBytes: 32,
      expectedEndpointId: "ep-1",
      expectedSchemaVersion: null,
    };
    const overDraft = createPredictionDraftFromExample({
      endpoint_id: "ep-1",
      instances: [{ text: "x".repeat(200) }],
    });
    const overResult = evaluatePredictionDraft(overDraft, fakePrepared);
    expect(overResult.exceedsByteLimit).toBe(true);
    expect(overResult.canSubmit).toBe(false);
    expect(validatorInvocations).toBe(0);

    // Non-finite numbers fail closed without invoking Ajv
    const nanResult = evaluatePredictionDraft(
      { rawText: "{}", parsedValue: { endpoint_id: "ep-1", val: Number.NaN }, parseError: null },
      fakePrepared,
    );
    expect(nanResult.canSubmit).toBe(false);
    expect(validatorInvocations).toBe(0);
  });

  it("preserves original numeric and boolean enum scalar types when selecting options by index (F05-C)", () => {
    const numEnum = [1, 2, 3.5] as const;
    expect(selectEnumOptionByIndex(numEnum, "0")).toBe(1);
    expect(typeof selectEnumOptionByIndex(numEnum, "0")).toBe("number");
    expect(selectEnumOptionByIndex(numEnum, "2")).toBe(3.5);
    expect(selectEnumOptionByIndex(numEnum, "9")).toBeUndefined();
    expect(selectEnumOptionByIndex(numEnum, "-1")).toBeUndefined();

    const boolEnum = [true, false] as const;
    expect(selectEnumOptionByIndex(boolEnum, "0")).toBe(true);
    expect(selectEnumOptionByIndex(boolEnum, "1")).toBe(false);

    // Updating a numeric enum field on a draft keeps strict number type so Ajv accepts it
    const enumSchema = {
      type: "object",
      properties: {
        endpoint_id: { type: "string" },
        instances: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              level: { type: "integer", enum: [1, 2, 3] },
              extra_meta: { type: "string" },
            },
            required: ["level"],
          },
        },
      },
      required: ["endpoint_id", "instances"],
    };
    const prepared = preparePredictionContract(enumSchema, "ep-enum", null);
    expect(prepared.supported).toBe(true);
    if (!prepared.supported) return;
    expect(prepared.form.supported).toBe(true);

    const draft = createPredictionDraftFromExample({
      endpoint_id: "ep-enum",
      instances: [{ level: 1, extra_meta: "preserve-me" }],
    });
    const selected = selectEnumOptionByIndex([1, 2, 3], "1")!;
    const updated = updateDraftInstanceField(draft, 0, null, "level", selected);
    expect((updated.parsedValue as { instances: { level: unknown; extra_meta: string }[] }).instances[0]).toEqual({
      level: 2,
      extra_meta: "preserve-me",
    });
    expect(evaluatePredictionDraft(updated, prepared).canSubmit).toBe(true);
  });

  it("never silently converts non-finite numeric values to null across raw-text-to-structured edits (F05-A)", () => {
    const prepared = preparePredictionContract(ACTUAL_MLP_SCHEMA, "synthetic-mlp", "1");
    expect(prepared.supported).toBe(true);
    if (!prepared.supported) return;

    const rawText = JSON.stringify(
      {
        endpoint_id: "synthetic-mlp",
        schema_version: "1",
        instances: [{ features: { sensor_a: 0.25, sensor_b: -0.5 } }],
      },
      null,
      2,
    );
    const fromRaw = updateDraftFromRawText(rawText);
    expect(fromRaw.parseError).toBeNull();

    // Updating a structured field with NaN or Infinity must NEVER serialize to null
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const edited = updateDraftInstanceField(fromRaw, 0, "features", "sensor_a", nonFinite);
      expect(edited.parseError).not.toBeNull();
      expect(edited.parsedValue).toBeNull();
      expect(edited.rawText).toBe(rawText);
      expect(edited.rawText).not.toContain("null");
      expect(evaluatePredictionDraft(edited, prepared).canSubmit).toBe(false);
    }

    // Appending a template containing NaN or creating from non-finite example must NEVER serialize to null
    const badAppend = appendDraftInstance(fromRaw, {
      features: { sensor_a: Number.NaN, sensor_b: 0.1 },
    });
    expect(badAppend.parseError).not.toBeNull();
    expect(badAppend.rawText).not.toContain("null");
    expect(evaluatePredictionDraft(badAppend, prepared).canSubmit).toBe(false);

    const badExample = createPredictionDraftFromExample({
      endpoint_id: "synthetic-mlp",
      schema_version: "1",
      instances: [{ features: { sensor_a: Number.POSITIVE_INFINITY, sensor_b: 0.1 } }],
    });
    expect(badExample.parseError).not.toBeNull();
    expect(badExample.rawText).not.toContain("null");
    expect(evaluatePredictionDraft(badExample, prepared).canSubmit).toBe(false);
  });
});
