import { describe, expect, it } from "vitest";

import { ApiError, AuthClient } from "../auth-client";
import { ManagementApiClient } from "../src/api/management/client";
import { PredictionApiClient } from "../src/api/prediction/client";
import { fetchJson, TransportError } from "../src/api/transport/httpClient";
import { UrlResolutionError } from "../src/api/transport/urlResolver";
import { SessionManager } from "../src/shared/auth/sessionManager";
import {
  classifyCapabilityFailure,
  validateCapabilitiesResponse,
} from "../src/shared/capabilities/capabilities";
import { normalizeApiFailure } from "../src/shared/errors/apiFailure";

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("FE02-V22 to V24: Capability discovery isolation and URL validation", () => {
  it("allows a prediction-only account to use Gateway capabilities when Management is empty or 403 (FE02-V22 / V23)", async () => {
    const executedMethods: Array<{ method: string; url: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      executedMethods.push({ method: init?.method ?? "GET", url });
      if (url.endsWith("/login")) {
        return jsonRes({ access_token: "pred-only-tok", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        return jsonRes({
          user_id: "uid-pred",
          tenant_id: "t1",
          username: "predictor",
          permissions: ["ml.predict"],
        });
      }
      if (url === "/mgmt/api/v1/platform/capabilities") {
        return jsonRes({ items: [] });
      }
      if (url === "/gateway/api/v1/platform/capabilities") {
        return jsonRes({
          items: [
            {
              id: "prediction-discovery",
              method: "GET",
              url: "/gateway/api/v1/prediction/endpoints",
              description: "Find assigned endpoints",
            },
            {
              id: "prediction",
              method: "POST",
              url: "/gateway/api/v1/prediction/predict",
              description: "Run inference",
            },
          ],
        });
      }
      return jsonRes({}, 404);
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    const gw = new PredictionApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    await session.login({ tenant_id: "t1", username: "predictor", password: "synthetic-password-123" });

    const mgmtCaps = await mgmt.getCapabilities();
    const gwCaps = await gw.getCapabilities();

    expect(mgmtCaps.data).toEqual([]);
    expect(gwCaps.data.map((c) => c.id)).toEqual(["prediction-discovery", "prediction"]);
    // POST capability is descriptive only and must NEVER be automatically executed (FE02-V24)
    expect(executedMethods.some((c) => c.url === "/gateway/api/v1/prediction/predict")).toBe(false);
    session.dispose();
  });

  it("validates capability URLs, flags unexposed /metrics and unknown IDs, and rejects cross-service URLs (FE02-V24)", () => {
    const validated = validateCapabilitiesResponse(
      "management",
      [
        { id: "metrics", method: "GET", url: "/mgmt/metrics", description: "Read operational metrics." },
        { id: "future-experimental", method: "GET", url: "/mgmt/api/v1/future", description: "Unknown id" },
      ],
      undefined,
      ORIGIN,
    );
    expect(validated[0]?.exposedInProxy).toBe(false);
    expect(validated[0]?.known).toBe(true);
    expect(validated[1]?.known).toBe(false);
    expect(validated[1]?.exposedInProxy).toBe(true);

    expect(() =>
      validateCapabilitiesResponse(
        "management",
        [{ id: "bad", method: "GET", url: "/gateway/api/v1/prediction/endpoints", description: "wrong service" }],
        undefined,
        ORIGIN,
      ),
    ).toThrow(UrlResolutionError);

    expect(
      classifyCapabilityFailure(
        normalizeApiFailure(
          new TransportError({
            kind: "http_error",
            message: "Forbidden",
            status: 403,
            requestId: "r-403",
            contentType: "application/json",
            errorCode: "FORBIDDEN",
          }),
          { service: "management", operationKind: "read" },
        ),
      ).status,
    ).toBe("forbidden");

    expect(
      classifyCapabilityFailure(
        normalizeApiFailure(
          new TransportError({
            kind: "http_error",
            message: "Not found",
            status: 404,
            requestId: "r-404",
            contentType: "application/json",
            errorCode: "NOT_FOUND",
          }),
          { service: "management", operationKind: "read" },
        ),
      ).status,
    ).toBe("unsupported");
  });
});

describe("FE02-V20 / V25 / V26 / V27: Shared error adapter, request-ID precedence, and mutation outcomes", () => {
  it("normalizes ML CollectionError, PlatformErrorEnvelope, FastAPI HTTPException, and validation arrays (FE02-V25)", async () => {
    // A. ML CollectionError
    await expect(
      fetchJson("/mgmt/api/v1/datasets", {
        fetchImpl: async () =>
          jsonRes(
            { code: "INVALID_REQUEST", message: "raw backend detail", request_id: "body-req-1", retryable: false },
            400,
          ),
      }).catch((err) => {
        const failure = normalizeApiFailure(err, { service: "management", operationKind: "read" });
        expect(failure).toMatchObject({
          service: "management",
          status: 400,
          code: "INVALID_REQUEST",
          requestId: "body-req-1",
          retryable: false,
          outcome: "rejected",
        });
        expect(failure.message).not.toContain("raw backend detail");
        throw err;
      }),
    ).rejects.toBeInstanceOf(TransportError);

    // B. PlatformErrorEnvelope
    try {
      await fetchJson("/mgmt/api/v1/identity/me", {
        fetchImpl: async () =>
          jsonRes(
            { error: { code: "http_error", message: "Auth required" }, request_id: "body-env-2" },
            401,
            { "X-Request-ID": "hdr-env-2" },
          ),
      });
    } catch (err) {
      const failure = normalizeApiFailure(err, { service: "management", operationKind: "read" });
      expect(failure.code).toBe("http_error");
      expect(failure.requestId).toBe("hdr-env-2");
    }

    // C. FastAPI HTTPException detail & validation detail array
    try {
      await fetchJson("/mgmt/api/v1/datasets", {
        fetchImpl: async () => jsonRes({ detail: [{ loc: ["body", "password"], msg: "bad", input: "SECRET_PW" }] }, 422),
      });
    } catch (err) {
      const failure = normalizeApiFailure(err, { service: "management", operationKind: "mutation" });
      expect(failure.status).toBe(422);
      expect(failure.message).not.toContain("SECRET_PW");
      expect(failure.requestId).toBeNull();
    }
  });

  it("enforces X-Request-ID precedence and special 413/422 correlation rules (FE02-V26)", async () => {
    // 422 without X-Request-ID header must NOT trust independent body request_id
    try {
      await fetchJson("/mgmt/api/v1/training/jobs", {
        fetchImpl: async () =>
          jsonRes(
            { code: "SCHEMA_MISMATCH", message: "bad", request_id: "independent-422-body-id", retryable: false },
            422,
          ),
      });
    } catch (err) {
      const failure = normalizeApiFailure(err, { service: "management", operationKind: "mutation" });
      expect(failure.requestId).toBeNull();
    }

    // 422 with X-Request-ID header uses header
    try {
      await fetchJson("/mgmt/api/v1/training/jobs", {
        fetchImpl: async () =>
          jsonRes(
            { code: "SCHEMA_MISMATCH", message: "bad", request_id: "body-id", retryable: false },
            422,
            { "X-Request-ID": "hdr-422-id" },
          ),
      });
    } catch (err) {
      const failure = normalizeApiFailure(err, { service: "management", operationKind: "mutation" });
      expect(failure.requestId).toBe("hdr-422-id");
    }

    // 413 omits body request_id -> reads X-Request-ID header
    try {
      await fetchJson("/mgmt/api/v1/training/jobs", {
        fetchImpl: async () =>
          jsonRes(
            { code: "PAYLOAD_TOO_LARGE", message: "too big", retryable: false },
            413,
            { "X-Request-ID": "hdr-413-id" },
          ),
      });
    } catch (err) {
      const failure = normalizeApiFailure(err, { service: "management", operationKind: "mutation" });
      expect(failure.status).toBe(413);
      expect(failure.code).toBe("PAYLOAD_TOO_LARGE");
      expect(failure.requestId).toBe("hdr-413-id");
    }
  });

  it("classifies cancelled/timed-out/503 mutations as unknown outcome and hides raw HTML bodies (FE02-V20 / V27)", async () => {
    const abortedMutation = normalizeApiFailure(
      new TransportError({
        kind: "aborted",
        message: "Request cancelled by caller",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: null,
      }),
      { service: "management", operationKind: "mutation" },
    );
    expect(abortedMutation.outcome).toBe("unknown");

    const abortedRead = normalizeApiFailure(
      new TransportError({
        kind: "aborted",
        message: "Request cancelled by caller",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: null,
      }),
      { service: "management", operationKind: "read" },
    );
    expect(abortedRead.outcome).toBe("rejected");

    try {
      await fetchJson("/gateway/api/v1/prediction/predict", {
        method: "POST",
        body: "{}",
        fetchImpl: async () =>
          new Response("<html><body>upstream 10.99.0.5:8001 reset</body></html>", {
            status: 503,
            headers: { "Content-Type": "text/html" },
          }),
      });
    } catch (err) {
      const failure = normalizeApiFailure(err, { service: "prediction", operationKind: "mutation" });
      expect(failure.status).toBe(503);
      expect(failure.outcome).toBe("unknown");
      expect(failure.message).not.toContain("10.99.0.5");
      expect(failure.requestId).toBeNull();
    }
  });

  it("F06: legacy AuthClient handles null, array, malformed, and unexpected error payloads safely without raw leakage", async () => {
    const cases: Array<{
      readonly name: string;
      readonly response: () => Response;
      readonly expectedStatus: number;
      readonly expectedCode: string;
      readonly expectedRequestId: string | null;
      readonly forbiddenSubstring: string;
    }> = [
      {
        name: "null JSON body",
        response: () =>
          new Response("null", {
            status: 500,
            headers: { "Content-Type": "application/json", "X-Request-ID": "hdr-null" },
          }),
        expectedStatus: 500,
        expectedCode: "http_error",
        expectedRequestId: "hdr-null",
        forbiddenSubstring: "TypeError",
      },
      {
        name: "JSON array body",
        response: () =>
          new Response(JSON.stringify([{ msg: "internal secret trace" }]), {
            status: 422,
            headers: { "Content-Type": "application/json", "X-Request-ID": "hdr-arr" },
          }),
        expectedStatus: 422,
        expectedCode: "http_error",
        expectedRequestId: "hdr-arr",
        forbiddenSubstring: "internal secret trace",
      },
      {
        name: "malformed HTML intermediary body",
        response: () =>
          new Response("<html><body>upstream 10.1.2.3 failed</body></html>", {
            status: 502,
            headers: { "Content-Type": "text/html" },
          }),
        expectedStatus: 502,
        expectedCode: "http_error",
        expectedRequestId: null,
        forbiddenSubstring: "10.1.2.3",
      },
      {
        name: "unexpected nested field types and arbitrary exception text",
        response: () =>
          new Response(
            JSON.stringify({
              error: "not-an-object",
              code: "AUTH_DENIED",
              message: "Traceback: sqlalchemy.exc.OperationalError",
              request_id: "body-req-1",
            }),
            {
              status: 403,
              headers: { "Content-Type": "application/json", "X-Request-ID": "hdr-req-1" },
            },
          ),
        expectedStatus: 403,
        expectedCode: "AUTH_DENIED",
        expectedRequestId: "hdr-req-1",
        forbiddenSubstring: "sqlalchemy",
      },
      {
        name: "422 without X-Request-ID does not fall back to independent body request_id",
        response: () =>
          new Response(
            JSON.stringify({
              code: "VALIDATION_ERROR",
              detail: [{ loc: ["body"], msg: "raw detail" }],
              request_id: "body-422-id",
            }),
            {
              status: 422,
              headers: { "Content-Type": "application/json" },
            },
          ),
        expectedStatus: 422,
        expectedCode: "VALIDATION_ERROR",
        expectedRequestId: null,
        forbiddenSubstring: "raw detail",
      },
    ];

    for (const tc of cases) {
      const client = new AuthClient("/api/v1", undefined, {
        fetchImpl: async () => tc.response(),
      });
      let caught: unknown;
      try {
        await client.login({ tenant_id: "t1", username: "u1", password: "synthetic-password-123" });
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.name).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status, tc.name).toBe(tc.expectedStatus);
      expect(apiErr.code, tc.name).toBe(tc.expectedCode);
      expect(apiErr.requestId, tc.name).toBe(tc.expectedRequestId);
      expect(apiErr.message, tc.name).not.toContain(tc.forbiddenSubstring);
    }
  });
});
