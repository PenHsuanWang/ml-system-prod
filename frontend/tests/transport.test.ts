import { describe, expect, it } from "vitest";

import { AuthClient } from "../auth-client";
import { ManagementApiClient } from "../src/api/management/client";
import { PredictionApiClient } from "../src/api/prediction/client";
import { fetchJson, TransportError } from "../src/api/transport/httpClient";

const ORIGIN = "http://127.0.0.1:8080";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}

describe("Dual-service typed clients and Native Fetch transport", () => {
  it("fetches Management platform info without attaching credentials and validates links", async () => {
    let observedUrl = "";
    let observedInit: RequestInit | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      observedUrl = String(input);
      observedInit = init;
      return jsonResponse(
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
          sign_in: "Use POST /api/v1/identity/login",
        },
        { status: 200, headers: { "X-Request-ID": "req-mgmt-1" } },
      );
    };

    const client = new ManagementApiClient({
      origin: ORIGIN,
      fetchImpl: mockFetch,
      getAuthHeaders: () => ({ Authorization: "Bearer must-not-be-sent-on-public-route" }),
    });
    const result = await client.getPlatformInfo();

    expect(observedUrl).toBe("/mgmt/api/v1/platform/info");
    expect(observedInit?.credentials).toBe("omit");
    expect(observedInit?.redirect).toBe("error");
    expect(new Headers(observedInit?.headers).get("Authorization")).toBeNull();
    expect(result.status).toBe(200);
    expect(result.requestId).toBe("req-mgmt-1");
    expect(result.data.service).toBe("management");
    expect(result.data.openapi_url).toBe("/mgmt/openapi.json");
  });

  it("fetches Prediction platform info and validates trusted cross-service identity links", async () => {
    const mockFetch: typeof fetch = async () =>
      jsonResponse(
        {
          service: "prediction-gateway",
          swagger_url: "/gateway/docs",
          redoc_url: "/gateway/redoc",
          openapi_url: "/gateway/openapi.json",
          capabilities_url: "/gateway/api/v1/platform/capabilities",
          identity: {
            login_url: "/mgmt/api/v1/identity/login",
            me_url: "/mgmt/api/v1/identity/me",
            logout_url: "/mgmt/api/v1/identity/logout",
          },
          sign_in: "Use POST /api/v1/identity/login",
        },
        { status: 200, headers: { "X-Request-ID": "req-gw-1" } },
      );

    const client = new PredictionApiClient({ origin: ORIGIN, fetchImpl: mockFetch });
    const result = await client.getPlatformInfo();

    expect(result.data.service).toBe("prediction-gateway");
    expect(result.data.identity?.login_url).toBe("/mgmt/api/v1/identity/login");
  });

  it("rejects wrong service identity fail-closed (FE01-V06)", async () => {
    const swappedFetch: typeof fetch = async () =>
      jsonResponse({
        service: "prediction-gateway",
        swagger_url: "/gateway/docs",
        redoc_url: "/gateway/redoc",
        openapi_url: "/gateway/openapi.json",
        capabilities_url: "/gateway/api/v1/platform/capabilities",
        identity: null,
        sign_in: "test",
      });

    const client = new ManagementApiClient({ origin: ORIGIN, fetchImpl: swappedFetch });
    await expect(client.getPlatformInfo()).rejects.toMatchObject({
      name: "TransportError",
      kind: "role_mismatch",
      errorCode: "ROLE_MISMATCH",
    });
  });

  it("rejects unexpected HTTP redirects (FE01-V15)", async () => {
    const redirectResponseFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });

    await expect(
      fetchJson("/mgmt/api/v1/platform/info", { fetchImpl: redirectResponseFetch }),
    ).rejects.toMatchObject({
      name: "TransportError",
      kind: "redirect",
      status: 302,
    });

    const redirectThrowFetch: typeof fetch = async () => {
      throw new TypeError("Failed to fetch: unexpected redirect");
    };
    await expect(
      fetchJson("/mgmt/api/v1/platform/info", { fetchImpl: redirectThrowFetch }),
    ).rejects.toMatchObject({
      name: "TransportError",
      kind: "redirect",
    });
  });

  it("handles caller cancellation and bounded timeout distinctly (FE01-V16)", async () => {
    const neverResolves: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    const callerController = new AbortController();
    const cancelPromise = fetchJson("/mgmt/api/v1/platform/info", {
      fetchImpl: neverResolves,
      signal: callerController.signal,
      timeoutMs: 5_000,
    });
    callerController.abort();
    await expect(cancelPromise).rejects.toMatchObject({
      name: "TransportError",
      kind: "aborted",
    });

    await expect(
      fetchJson("/mgmt/api/v1/platform/info", {
        fetchImpl: neverResolves,
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({
      name: "TransportError",
      kind: "timeout",
    });
  });

  it("handles backend unavailable JSON errors and non-JSON proxy errors explicitly (FE01-V17)", async () => {
    const unavailableFetch: typeof fetch = async () =>
      jsonResponse(
        { code: "DEPENDENCY_UNAVAILABLE", message: "Backend unavailable", retryable: true },
        { status: 503, headers: { "X-Request-ID": "req-503" } },
      );

    await expect(
      fetchJson("/mgmt/api/v1/platform/info", { fetchImpl: unavailableFetch }),
    ).rejects.toMatchObject({
      name: "TransportError",
      kind: "http_error",
      status: 503,
      requestId: "req-503",
      errorCode: "DEPENDENCY_UNAVAILABLE",
      message: "Backend unavailable",
    });

    const htmlFallbackFetch: typeof fetch = async () =>
      new Response("<!doctype html><html><body>SPA</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });

    await expect(
      fetchJson("/mgmt/api/v1/platform/info", { fetchImpl: htmlFallbackFetch }),
    ).rejects.toMatchObject({
      name: "TransportError",
      kind: "invalid_content_type",
      status: 200,
    });

    const html502Fetch: typeof fetch = async () =>
      new Response("<html><body>502 Bad Gateway</body></html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      });

    let captured: unknown;
    try {
      await fetchJson("/mgmt/api/v1/platform/info", { fetchImpl: html502Fetch });
    } catch (err) {
      captured = err;
    }
    expect(captured).toBeInstanceOf(TransportError);
    expect((captured as TransportError).kind).toBe("http_error");
    expect((captured as TransportError).status).toBe(502);
    expect((captured as TransportError).rawTextPreview).toContain("502 Bad Gateway");
  });

  it("preserves existing AuthClient compatibility with prefixed same-origin apiBase", () => {
    const auth = new AuthClient("/mgmt/api/v1");
    expect(auth.hasSession).toBe(false);
    expect(() => new AuthClient("https://evil.example/api/v1")).toThrow();
    expect(() => new AuthClient("//evil.example/api/v1")).toThrow();
  });
});
