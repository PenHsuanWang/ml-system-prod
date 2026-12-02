import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import type { EndpointDetail, EndpointSummary } from "../src/api/prediction/client";
import { TransportError } from "../src/api/transport/httpClient";
import { App } from "../src/app/App";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import {
  createGatewayCursorState,
  interpretGatewayCursorPage,
} from "../src/shared/pagination/pagination";
import {
  PredictionExecutionController,
  type PredictionSubmissionContext,
} from "../src/shared/prediction/predictionController";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";
import {
  evaluatePredictionDraft,
  PredictionSchemaCache,
} from "../src/shared/schema/predictionSchema";
import {
  makeSyntheticEbmEndpointDetail,
  makeSyntheticMlpEndpointDetail,
} from "./portalFixtures";

const ORIGIN = "http://127.0.0.1:8080";
const SYNTHETIC_TOKEN = "tok-portal-synthetic-only";

function jsonRes(body: unknown, status = 200, requestId = "req-portal-1"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function makePredictionOnlyCaps(): DualCapabilityState {
  return {
    management: { status: "empty", items: [], requestId: "r-m" },
    prediction: {
      status: "available",
      items: [
        {
          id: "prediction-discovery",
          method: "GET",
          url: "/gateway/api/v1/prediction/endpoints",
          description: "Discover prediction endpoints",
          known: true,
          exposedInProxy: true,
        },
        {
          id: "prediction",
          method: "POST",
          url: "/gateway/api/v1/prediction/predict",
          description: "Run prediction",
          known: true,
          exposedInProxy: true,
        },
      ],
      requestId: "r-g",
    },
  };
}

async function createSignedInRuntime(
  permissions: readonly string[],
  customFetch?: typeof fetch,
) {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/identity/login")) {
      return jsonRes({ access_token: SYNTHETIC_TOKEN, token_type: "bearer", expires_in: 900 });
    }
    if (url.endsWith("/identity/me")) {
      return jsonRes({
        user_id: "u-portal-1",
        tenant_id: "tenant-alpha",
        username: "alpha_predictor",
        permissions,
      });
    }
    if (url.endsWith("/identity/logout")) {
      return new Response(null, { status: 204, headers: { "X-Request-ID": "req-logout-1" } });
    }
    if (customFetch) {
      return customFetch(input, init);
    }
    return jsonRes({});
  };

  const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl });
  runtime.sessionManager.applyIdentityDiscovery(
    {
      service: "management",
      swagger_url: "/mgmt/docs",
      redoc_url: "/mgmt/redoc",
      openapi_url: "/mgmt/openapi.json",
      capabilities_url: "/mgmt/api/v1/platform/capabilities",
      identity: {
        login_url: "/mgmt/api/v1/identity/login",
        me_url: "/mgmt/api/v1/identity/me",
        logout_url: "/mgmt/api/v1/identity/logout",
      },
      sign_in: "Use POST /mgmt/api/v1/identity/login",
    },
    null,
  );
  await runtime.sessionManager.login(
    {
      tenant_id: "tenant-alpha",
      username: "alpha_predictor",
      password: "synthetic-password-123",
    },
    { requireDiscoveredIdentity: true },
  );
  return runtime;
}

function makeEndpointSummary(detail: EndpointDetail): EndpointSummary {
  return {
    endpoint_id: detail.endpoint_id,
    display_name: detail.display_name,
    purpose: detail.purpose,
    registered_model: detail.registered_model,
    model_version: detail.model_version,
    generation: detail.generation,
    route_revision: detail.route_revision,
    route_state: detail.route_state,
    readiness: detail.readiness,
    contract_status: detail.contract_status,
    input_schema_version: detail.input_schema_version,
    detail_url: detail.detail_url,
  };
}

function buildSubmissionCtx(
  controller: PredictionExecutionController,
  detail: EndpointDetail | null,
  cache: PredictionSchemaCache,
  overrides: Partial<PredictionSubmissionContext> = {},
): PredictionSubmissionContext {
  const prepared = detail ? cache.getOrPrepare(detail) : null;
  const snap = controller.getSnapshot();
  const evaluated = snap.draft && prepared ? evaluatePredictionDraft(snap.draft, prepared) : null;
  return {
    detail,
    detailRefreshing: false,
    detailFailed: false,
    prepared,
    evaluated,
    capabilityGate: "available",
    ...overrides,
  };
}

describe("B1-V01..V12 & V25..V27: Portal Catalog, Endpoint Detail, Technical Contract, Integration Guide & Cache/Auth Boundaries", () => {
  it("B1-V01 / V03 / V06 / V09 / V27: prediction-only account accesses Catalog, Detail, Playground and restores deep links safely", async () => {
    const unauthRuntime = createFrontendRuntime({ origin: ORIGIN });
    const deepLinkHtml = renderToStaticMarkup(
      <App runtime={unauthRuntime} initialPath="/portal/endpoints/synthetic-ebm/playground" />,
    );
    expect(deepLinkHtml).toContain('data-testid="unauthenticated-shell"');
    expect(deepLinkHtml).toContain("/portal/endpoints/synthetic-ebm/playground");
    expect(deepLinkHtml).not.toContain('data-testid="portal-endpoint-playground-page"');
    unauthRuntime.dispose();

    const runtime = await createSignedInRuntime(["ml.predict"]);
    const session = runtime.sessionManager.getSnapshot();
    const principal = session.principal!;
    const mlp = makeSyntheticMlpEndpointDetail();
    const ebm = makeSyntheticEbmEndpointDetail();

    const cursorScope = createGatewayCursorState({
      sessionEpoch: session.epoch,
      tenantId: principal.tenant_id,
      actorId: principal.user_id,
      limit: 25,
    });
    const page1 = interpretGatewayCursorPage(
      {
        observed_at: 1_700_000_000,
        items: [makeEndpointSummary(mlp), makeEndpointSummary(ebm)],
        next_cursor: "opaque-cursor-page-2",
      },
      cursorScope,
    );

    const catalogKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "prediction",
      "portal-endpoints",
      [25, "page-1"],
    );
    runtime.queryCache.getSnapshot().client.setQueryData(catalogKey, {
      interpreted: page1,
      requestId: "req-cat-1",
    });

    const catalogHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal" capabilitiesOverride={makePredictionOnlyCaps()} />,
    );
    expect(catalogHtml).toContain('data-testid="portal-catalog-page"');
    expect(catalogHtml).toContain('data-testid="portal-endpoints-table"');
    expect(catalogHtml).toContain("Synthetic MLP Classifier");
    expect(catalogHtml).toContain("Synthetic EBM Spectrogram Model");
    expect(catalogHtml).toContain("unknown");
    expect(catalogHtml).toContain('data-testid="portal-pagination-next"');
    expect(catalogHtml).toContain('data-testid="portal-direct-endpoint-input"');
    expect(catalogHtml).not.toContain(SYNTHETIC_TOKEN);

    runtime.dispose();
  });

  it("B1-V02: unauthorized Management-only account sees ForbiddenState on /portal and /portal/endpoints/:id/playground with zero protected data", async () => {
    const runtime = await createSignedInRuntime(["ml.train"]);
    const mgmtOnlyCaps: DualCapabilityState = {
      management: { status: "empty", items: [], requestId: "r-m" },
      prediction: { status: "empty", items: [], requestId: "r-g" },
    };
    const playgroundHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath="/portal/endpoints/synthetic-ebm/playground"
        capabilitiesOverride={mgmtOnlyCaps}
      />,
    );
    expect(playgroundHtml).toContain('data-testid="forbidden-state"');
    expect(playgroundHtml).not.toContain('data-testid="portal-endpoint-playground-page"');
    expect(playgroundHtml).not.toContain('data-testid="prediction-playground-panel"');
    expect(playgroundHtml).not.toContain("Synthetic EBM Spectrogram Model");
    expect(playgroundHtml).not.toContain("dep-ebm-001");
    runtime.dispose();
  });

  it("B1-V04 / V05 / V07 / V08 / V25: distinguishes empty, unavailable (503), expired cursor (422), empty page with continuation, and hides cached rows on 403", async () => {
    const runtime = await createSignedInRuntime(["ml.predict"]);
    const session = runtime.sessionManager.getSnapshot();
    const principal = session.principal!;
    const client = runtime.queryCache.getSnapshot().client;
    const catalogKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "prediction",
      "portal-endpoints",
      [25, "page-1"],
    );
    const cursorScope = createGatewayCursorState({
      sessionEpoch: session.epoch,
      tenantId: principal.tenant_id,
      actorId: principal.user_id,
      limit: 25,
    });

    // B1-V04 + B1-V08: Empty page WITH continuation cursor keeps Next Page control rendered outside ResourceTable
    const emptyWithNext = interpretGatewayCursorPage(
      { observed_at: 1_700_000_000, items: [], next_cursor: "opaque-next-after-empty" },
      cursorScope,
    );
    client.setQueryData(catalogKey, { interpreted: emptyWithNext, requestId: "req-empty-1" });
    const emptyWithNextHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal" capabilitiesOverride={makePredictionOnlyCaps()} />,
    );
    expect(emptyWithNextHtml).toContain("No active prediction endpoints on this page");
    expect(emptyWithNextHtml).toContain('data-testid="portal-catalog-pagination"');
    expect(emptyWithNextHtml).toContain('data-testid="portal-pagination-next"');

    // B1-V05: Gateway 503 renders UnavailableState (distinct from empty)
    const err503 = new TransportError({
      kind: "http_error",
      message: "Prediction Gateway unavailable",
      status: 503,
      requestId: "req-503-gw",
      contentType: "application/json",
      errorCode: "SERVICE_UNAVAILABLE",
    });
    const queryObj = client.getQueryCache().find({ queryKey: catalogKey });
    expect(queryObj).toBeDefined();
    queryObj!.setState({ status: "error", error: err503, fetchStatus: "idle" });
    const unavailableHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal" capabilitiesOverride={makePredictionOnlyCaps()} />,
    );
    expect(unavailableHtml).toContain('data-testid="portal-endpoints-unavailable"');
    expect(unavailableHtml).not.toContain('data-testid="portal-endpoints-table"');

    // B1-V07: Expired/invalid cursor 422 renders explicit first-page recovery button
    const err422Cursor = new TransportError({
      kind: "http_error",
      message: "Invalid or expired cursor token",
      status: 422,
      requestId: "req-422-cur",
      contentType: "application/json",
      errorCode: "INVALID_CURSOR",
      isCursorError: true,
    });
    queryObj!.setState({ status: "error", error: err422Cursor, fetchStatus: "idle" });
    const cursorErrHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal" capabilitiesOverride={makePredictionOnlyCaps()} />,
    );
    expect(cursorErrHtml).toContain('data-testid="portal-endpoints-cursor-error"');
    expect(cursorErrHtml).toContain('data-testid="portal-cursor-reset-button"');

    // B1-V25: Previously cached protected endpoints are hidden immediately when refetch fails with 403
    const mlp = makeSyntheticMlpEndpointDetail();
    const cachedPage = interpretGatewayCursorPage(
      { observed_at: 1_700_000_000, items: [makeEndpointSummary(mlp)], next_cursor: null },
      cursorScope,
    );
    client.setQueryData(catalogKey, { interpreted: cachedPage, requestId: "req-cached" });
    const err403 = new TransportError({
      kind: "http_error",
      message: "ml:predict is required",
      status: 403,
      requestId: "req-403-revoked",
      contentType: "application/json",
      errorCode: "FORBIDDEN",
    });
    queryObj!.setState({ status: "error", error: err403, fetchStatus: "idle" });
    const deniedAfterCacheHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal" capabilitiesOverride={makePredictionOnlyCaps()} />,
    );
    expect(deniedAfterCacheHtml).toContain('data-testid="portal-endpoints-error"');
    expect(deniedAfterCacheHtml).toContain("Endpoint Discovery Restricted");
    expect(deniedAfterCacheHtml).not.toContain("Synthetic MLP Classifier");
    expect(deniedAfterCacheHtml).not.toContain('data-testid="portal-endpoints-table"');

    runtime.dispose();
  });

  it("B1-V10 / V11 / V12 / V25 / V26: renders Endpoint Detail Overview, Complete EBM Technical Contract, Incomplete Legacy Contract, Integration Guide, and hides cached detail on 403/404", async () => {
    const runtime = await createSignedInRuntime(["ml.predict"]);
    const session = runtime.sessionManager.getSnapshot();
    const principal = session.principal!;
    const client = runtime.queryCache.getSnapshot().client;

    const ebm = makeSyntheticEbmEndpointDetail();
    const ebmKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "prediction",
      "endpoint-detail",
      [ebm.endpoint_id],
    );
    client.setQueryData(ebmKey, { status: 200, requestId: "req-ebm-1", contentType: "application/json", data: ebm });

    // Overview tab keeps route_state, contract_status, and readiness=unknown separate
    const overviewHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath={`/portal/endpoints/${ebm.endpoint_id}`}
        capabilitiesOverride={makePredictionOnlyCaps()}
      />,
    );
    expect(overviewHtml).toContain('data-testid="portal-overview-tab"');
    expect(overviewHtml).toContain('data-testid="detail-endpoint-id"');
    expect(overviewHtml).toContain("readiness: unknown");
    expect(overviewHtml).toContain("route: active");
    expect(overviewHtml).toContain("contract: complete");

    // B1-V11: Technical Contract tab displays full EBM contract, [7, 4, 9, 31] summary, units, semantics, raw schemas
    const contractHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath={`/portal/endpoints/${ebm.endpoint_id}?tab=contract`}
        capabilitiesOverride={makePredictionOnlyCaps()}
      />,
    );
    expect(contractHtml).toContain('data-testid="technical-contract-inspector"');
    expect(contractHtml).toContain('data-testid="contract-tensor-summary"');
    expect(contractHtml).toContain("[7, 4, 9, 31]");
    expect(contractHtml).toContain("7,812");
    expect(contractHtml).toContain("HeadPressureZone1");
    expect(contractHtml).toContain('data-testid="contract-raw-input-schema"');
    expect(contractHtml).toContain('data-testid="contract-raw-output-schema"');
    expect(contractHtml).toContain("uncalibrated_latent_mean_plus_std");

    // B1-V26: Integration Guide renders sanitized curl/fetch/limits/retry/M2M boundary without bearer token
    const guideHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath={`/portal/endpoints/${ebm.endpoint_id}?tab=integration`}
        capabilitiesOverride={makePredictionOnlyCaps()}
      />,
    );
    expect(guideHtml).toContain('data-testid="integration-guide-panel"');
    expect(guideHtml).toContain("/gateway/api/v1/prediction/predict");
    expect(guideHtml).toContain("--data-binary @request.json");
    expect(guideHtml).toContain('data-testid="integration-m2m-boundary"');
    expect(guideHtml).not.toContain(SYNTHETIC_TOKEN);

    // B1-V10 & B1-V25: 404 hides cached endpoint detail and never leaks cross-tenant existence
    const ebmQueryObj = client.getQueryCache().find({ queryKey: ebmKey })!;
    ebmQueryObj.setState({
      status: "error",
      error: new TransportError({
        kind: "http_error",
        message: "Unknown or invisible endpoint",
        status: 404,
        requestId: "req-404-ep",
        contentType: "application/json",
        errorCode: "NOT_FOUND",
      }),
      fetchStatus: "idle",
    });
    const notFoundHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath={`/portal/endpoints/${ebm.endpoint_id}`}
        capabilitiesOverride={makePredictionOnlyCaps()}
      />,
    );
    expect(notFoundHtml).toContain('data-testid="portal-endpoint-not-found"');
    expect(notFoundHtml).not.toContain("Synthetic EBM Spectrogram Model");

    // B1-V12: Incomplete legacy contract renders disabled Playground notice with no bypass
    const legacy = makeSyntheticMlpEndpointDetail({
      endpoint_id: "legacy-incomplete",
      display_name: "Legacy Endpoint",
      contract_status: "incomplete",
      contract: null,
      request_example: null,
      contract_digest: null,
    });
    const legacyKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "prediction",
      "endpoint-detail",
      [legacy.endpoint_id],
    );
    client.setQueryData(legacyKey, { status: 200, requestId: "req-leg-1", contentType: "application/json", data: legacy });
    const legacyPlaygroundHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath={`/portal/endpoints/${legacy.endpoint_id}/playground`}
        capabilitiesOverride={makePredictionOnlyCaps()}
      />,
    );
    expect(legacyPlaygroundHtml).toContain('data-testid="incomplete-contract-notice"');
    expect(legacyPlaygroundHtml).not.toContain('data-testid="submit-prediction-button"');

    runtime.dispose();
  });
});

describe("B1-V12..V24: Interactive Prediction Execution Engine, EBM/MLP Validation, Double-Submit Lock, Stale-Contract Refresh & Races", () => {
  it("B1-V13 / V16 / V18 / V19 / V20: validates MLP structured edits, submits once on duplicate clicks, and surfaces HTTP errors without blind retry", async () => {
    let predictCalls = 0;
    let releasePredict: ((res: Response) => void) | null = null;
    const runtime = await createSignedInRuntime(["ml.predict"], async (input) => {
      const url = String(input);
      if (url.endsWith("/prediction/predict")) {
        predictCalls += 1;
        if (predictCalls === 1) {
          return await new Promise<Response>((resolve) => {
            releasePredict = resolve;
          });
        }
        return jsonRes(
          { code: "SERVICE_UNAVAILABLE", message: "Serving temporarily unavailable", request_id: "req-503-p", retryable: true },
          503,
          "req-503-p",
        );
      }
      return jsonRes({});
    });

    const mlp = makeSyntheticMlpEndpointDetail();
    const cache = new PredictionSchemaCache(16);
    const controller = new PredictionExecutionController(runtime, mlp.endpoint_id);
    const prepared = cache.getOrPrepare(mlp);
    expect(prepared.supported).toBe(true);
    if (prepared.supported) {
      expect(prepared.form.supported).toBe(true);
    }
    controller.syncDetail(mlp, prepared);
    expect(controller.getSnapshot().editorMode).toBe("form");

    // B1-V16: Out-of-range structured field blocks submission
    controller.updateInstanceField(0, "features", "sensor_a", 250);
    let ctx = buildSubmissionCtx(controller, mlp, cache);
    expect(ctx.evaluated?.canSubmit).toBe(false);
    expect(controller.evaluateGuard(ctx).allowed).toBe(false);

    // B1-V13: Valid value re-enables submission
    controller.updateInstanceField(0, "features", "sensor_a", 0.75);
    ctx = buildSubmissionCtx(controller, mlp, cache);
    expect(ctx.evaluated?.canSubmit).toBe(true);
    expect(controller.evaluateGuard(ctx).allowed).toBe(true);

    // B1-V18 + B1-V19: Concurrent duplicate clicks fire only ONE HTTP request
    const refetchNoop = async () => ({ isError: false, data: mlp });
    const p1 = controller.submitPrediction(ctx, refetchNoop);
    const p2 = controller.submitPrediction(ctx, refetchNoop);
    expect(predictCalls).toBe(1);
    expect(controller.getSnapshot().submitting).toBe(true);

    releasePredict!(
      jsonRes(
        {
          predictions: [{ class_id: 1, label: "positive", score: 0.81, score_kind: "uncalibrated_softmax" }],
          provenance: {
            endpoint_id: mlp.endpoint_id,
            deployment_id: mlp.deployment_id,
            generation: mlp.generation,
            registered_model: mlp.registered_model,
            model_version: mlp.model_version,
            input_schema_version: "1",
            spec_digest: "e".repeat(64),
            manifest_digest: mlp.manifest_digest,
            pod_uid: "",
          },
          request_id: "req-pred-ok-1",
        },
        200,
        "req-pred-ok-1",
      ),
    );
    await Promise.all([p1, p2]);
    expect(predictCalls).toBe(1);
    expect(controller.getSnapshot().submitting).toBe(false);
    expect(controller.getSnapshot().execution?.httpStatus).toBe(200);
    expect(controller.getSnapshot().execution?.provenanceComparison.matched).toBe(true);

    // B1-V20: 503 error is recorded with zero automatic retries (predictCalls increments by exactly 1)
    ctx = buildSubmissionCtx(controller, mlp, cache);
    await controller.submitPrediction(ctx, refetchNoop);
    expect(predictCalls).toBe(2);
    expect(controller.getSnapshot().submitError?.status).toBe(503);

    controller.dispose();
    runtime.dispose();
  });

  it("B1-V12 / V14 / V15 / V17: validates complex EBM [7,4,9,31] Raw JSON, blocks >8 MiB payloads, fails closed on unsupported schema keywords, and blocks incomplete contracts", async () => {
    let ebmSubmittedBody = "";
    const runtime = await createSignedInRuntime(["ml.predict"], async (input, init) => {
      if (String(input).endsWith("/prediction/predict")) {
        ebmSubmittedBody = String(init?.body ?? "");
        return jsonRes(
          {
            predictions: [
              {
                mu: 0.31,
                sigma: 0.08,
                raw_nn_score: 0.39,
                score_kind: "uncalibrated_latent_mean_plus_std",
                latent: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
              },
            ],
            provenance: {
              endpoint_id: "synthetic-ebm",
              deployment_id: "dep-ebm-001",
              generation: 2,
              registered_model: "synthetic-ebm-cnn",
              model_version: "1",
              input_schema_version: "ebm-spectrogram-input-v1",
              spec_digest: "f".repeat(64),
              manifest_digest: "a".repeat(64),
              pod_uid: "pod-ebm-1",
            },
            request_id: "req-ebm-pred-1",
          },
          200,
          "req-ebm-pred-1",
        );
      }
      return jsonRes({});
    });

    const ebm = makeSyntheticEbmEndpointDetail();
    const cache = new PredictionSchemaCache(16);
    const controller = new PredictionExecutionController(runtime, ebm.endpoint_id);
    const prepared = cache.getOrPrepare(ebm);

    // B1-V14: EBM compiles safely in Ajv, falls back cleanly to lossless Raw JSON editor
    expect(prepared.supported).toBe(true);
    if (prepared.supported) {
      expect(prepared.form.supported).toBe(false);
    }
    controller.syncDetail(ebm, prepared);
    expect(controller.getSnapshot().editorMode).toBe("json");

    const ctxValid = buildSubmissionCtx(controller, ebm, cache);
    expect(ctxValid.evaluated?.canSubmit).toBe(true);
    await controller.submitPrediction(ctxValid, async () => ({ isError: false, data: ebm }));
    expect(ebmSubmittedBody).toContain("ebm-spectrogram-input-v1");
    expect(controller.getSnapshot().execution?.result.provenance.pod_uid).toBe("pod-ebm-1");

    // B1-V17: Oversized serialized payload (> max_body_bytes) is blocked before schema validation
    const tightLimitEbm = makeSyntheticEbmEndpointDetail({
      contract: {
        ...ebm.contract!,
        limits: { max_batch: 16, max_body_bytes: 1_024 },
      },
      contract_digest: "9".repeat(64),
    });
    const tightPrepared = cache.getOrPrepare(tightLimitEbm);
    const ctxTooBig = buildSubmissionCtx(controller, tightLimitEbm, cache, {
      prepared: tightPrepared,
      evaluated: evaluatePredictionDraft(controller.getSnapshot().draft!, tightPrepared),
    });
    expect(ctxTooBig.evaluated?.exceedsByteLimit).toBe(true);
    expect(ctxTooBig.evaluated?.canSubmit).toBe(false);
    expect(controller.evaluateGuard(ctxTooBig).allowed).toBe(false);

    // B1-V15: Unsupported schema keyword (`format` or unreviewed regex) fails closed
    const unsafeSchemaEbm = makeSyntheticEbmEndpointDetail({
      contract_digest: "8".repeat(64),
      contract: {
        ...ebm.contract!,
        input_schema: {
          type: "object",
          properties: { endpoint_id: { type: "string", format: "email" } },
        },
      },
    });
    const unsafePrepared = cache.getOrPrepare(unsafeSchemaEbm);
    expect(unsafePrepared.supported).toBe(false);
    if (!unsafePrepared.supported) {
      expect(unsafePrepared.code).toBe("UNSUPPORTED_FORMAT_KEYWORD");
    }

    // B1-V12: Incomplete legacy contract blocks submission
    const incomplete = makeSyntheticEbmEndpointDetail({
      contract_status: "incomplete",
      contract: null,
      request_example: null,
    });
    const incPrepared = cache.getOrPrepare(incomplete);
    expect(incPrepared.supported).toBe(false);
    expect(
      controller.evaluateGuard(buildSubmissionCtx(controller, incomplete, cache)).allowed,
    ).toBe(false);

    controller.dispose();
    runtime.dispose();
  });

  it("B1-V21 / V22: handles generation change provenance mismatch -> refresh -> explicit review gate and failed refresh recovery", async () => {
    const runtime = await createSignedInRuntime(["ml.predict"], async (input) => {
      if (String(input).endsWith("/prediction/predict")) {
        return jsonRes(
          {
            predictions: [{ class_id: 0, label: "negative", score: 0.62, score_kind: "uncalibrated_softmax" }],
            provenance: {
              endpoint_id: "synthetic-mlp",
              deployment_id: "dep-mlp-002",
              generation: 2, // Changed from discovered gen 1!
              registered_model: "synthetic-mlp-model",
              model_version: "4",
              input_schema_version: "1",
              spec_digest: "e".repeat(64),
              manifest_digest: "f".repeat(64),
              pod_uid: "",
            },
            request_id: "req-gen-shift-1",
          },
          200,
          "req-gen-shift-1",
        );
      }
      return jsonRes({});
    });

    const mlpGen1 = makeSyntheticMlpEndpointDetail({ generation: 1 });
    const mlpGen2 = makeSyntheticMlpEndpointDetail({
      generation: 2,
      deployment_id: "dep-mlp-002",
      model_version: "4",
      manifest_digest: "f".repeat(64),
    });
    const cache = new PredictionSchemaCache(16);
    const controller = new PredictionExecutionController(runtime, mlpGen1.endpoint_id);
    controller.syncDetail(mlpGen1, cache.getOrPrepare(mlpGen1));

    // B1-V22: First simulate a failed detail refresh after mismatch -> remains blocked in refresh_failed
    const ctxGen1 = buildSubmissionCtx(controller, mlpGen1, cache);
    await controller.submitPrediction(ctxGen1, async () => ({
      isError: true,
      error: new TransportError({
        kind: "http_error",
        message: "Gateway unavailable during refresh",
        status: 503,
        requestId: "req-ref-fail",
        contentType: "application/json",
        errorCode: "UNAVAILABLE",
      }),
    }));

    expect(controller.getSnapshot().execution?.result.provenance.generation).toBe(2);
    expect(controller.getSnapshot().execution?.discoveredAtSubmit.generation).toBe(1);
    expect(controller.getSnapshot().execution?.provenanceComparison.matched).toBe(false);
    expect(controller.getSnapshot().staleState).toBe("refresh_failed");
    expect(controller.evaluateGuard(buildSubmissionCtx(controller, mlpGen1, cache)).allowed).toBe(false);

    // B1-V21: Retry refresh succeeds -> enters awaiting_review, syncs gen 2 contract, keeps previous result intact, requires explicit acknowledge
    await controller.triggerStaleDetailRefresh(async () => ({ isError: false, data: mlpGen2 }));
    controller.syncDetail(mlpGen2, cache.getOrPrepare(mlpGen2));
    expect(controller.getSnapshot().staleState).toBe("awaiting_review");
    expect(controller.getSnapshot().execution?.result.provenance.generation).toBe(2);
    expect(controller.getSnapshot().execution?.discoveredAtSubmit.generation).toBe(1);
    expect(controller.evaluateGuard(buildSubmissionCtx(controller, mlpGen2, cache)).allowed).toBe(false);

    // Explicit user acknowledgement unlocks submission
    controller.acknowledgeRefreshedContract();
    expect(controller.getSnapshot().staleState).toBe("fresh");
    expect(controller.evaluateGuard(buildSubmissionCtx(controller, mlpGen2, cache)).allowed).toBe(true);

    // B1-F06: Thrown exception during stale refresh never leaves controller stuck in "refreshing"
    await controller.triggerStaleDetailRefresh(async () => {
      throw new Error("Simulated transport rejection");
    });
    expect(controller.getSnapshot().staleState).toBe("refresh_failed");
    expect(controller.getSnapshot().staleRefreshError).not.toBeNull();

    // B1-F02 + B1-F06: Confirmed 403 during stale refresh revokes protected execution immediately
    await controller.triggerStaleDetailRefresh(async () => ({
      isError: true,
      error: new TransportError({
        kind: "http_error",
        message: "Permission revoked during refresh",
        status: 403,
        requestId: "req-403-stale",
        contentType: "application/json",
        errorCode: "FORBIDDEN",
      }),
    }));
    expect(controller.getSnapshot().execution).toBeNull();
    expect(controller.getSnapshot().draft).toBeNull();
    expect(controller.getSnapshot().staleState).toBe("fresh");

    controller.dispose();
    runtime.dispose();
  });

  it("B1-V23 / V24: fences late responses on rapid endpoint switching and logout / account switch", async () => {
    const pendingResolvers: Array<(res: Response) => void> = [];
    const runtime = await createSignedInRuntime(["ml.predict"], async (input) => {
      if (String(input).endsWith("/prediction/predict")) {
        return await new Promise<Response>((resolve) => {
          pendingResolvers.push(resolve);
        });
      }
      return jsonRes({});
    });

    const mlp = makeSyntheticMlpEndpointDetail();
    const ebm = makeSyntheticEbmEndpointDetail();
    const cache = new PredictionSchemaCache(16);
    const controller = new PredictionExecutionController(runtime, mlp.endpoint_id);
    controller.syncDetail(mlp, cache.getOrPrepare(mlp));

    // B1-V23: Switch endpoint while prediction is in flight -> old response cannot populate new endpoint
    const ctxMlp = buildSubmissionCtx(controller, mlp, cache);
    const inFlightMlp = controller.submitPrediction(ctxMlp, async () => ({ isError: false, data: mlp }));
    expect(pendingResolvers).toHaveLength(1);

    controller.syncContext(ebm.endpoint_id, runtime.sessionManager.getSnapshot().epoch);
    controller.syncDetail(ebm, cache.getOrPrepare(ebm));

    pendingResolvers[0]!(
      jsonRes({
        predictions: [{ class_id: 1, label: "positive", score: 0.9, score_kind: "uncalibrated_softmax" }],
        provenance: {
          endpoint_id: mlp.endpoint_id,
          deployment_id: mlp.deployment_id,
          generation: mlp.generation,
          registered_model: mlp.registered_model,
          model_version: mlp.model_version,
          input_schema_version: "1",
          spec_digest: "e".repeat(64),
          manifest_digest: mlp.manifest_digest,
          pod_uid: "",
        },
        request_id: "req-late-mlp",
      }),
    );
    await inFlightMlp;
    expect(controller.getSnapshot().endpointId).toBe(ebm.endpoint_id);
    expect(controller.getSnapshot().execution).toBeNull();

    // B1-V24: Logout while prediction is in flight -> epoch increments & late response is discarded
    const ctxEbm = buildSubmissionCtx(controller, ebm, cache);
    const inFlightEbm = controller.submitPrediction(ctxEbm, async () => ({ isError: false, data: ebm }));
    expect(pendingResolvers).toHaveLength(2);

    await runtime.sessionManager.logout();
    controller.syncContext(ebm.endpoint_id, runtime.sessionManager.getSnapshot().epoch);

    pendingResolvers[1]!(
      jsonRes({
        predictions: [{ mu: 1, sigma: 0.1, raw_nn_score: 1.1, score_kind: "uncalibrated_latent_mean_plus_std", latent: [0] }],
        provenance: {
          endpoint_id: ebm.endpoint_id,
          deployment_id: ebm.deployment_id,
          generation: ebm.generation,
          registered_model: ebm.registered_model,
          model_version: ebm.model_version,
          input_schema_version: "ebm-spectrogram-input-v1",
          spec_digest: "f".repeat(64),
          manifest_digest: ebm.manifest_digest,
          pod_uid: "",
        },
        request_id: "req-late-ebm",
      }),
    );
    await inFlightEbm;
    expect(controller.getSnapshot().execution).toBeNull();
    expect(controller.getSnapshot().submitting).toBe(false);

    controller.dispose();
    runtime.dispose();
  });
});
