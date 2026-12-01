import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Connect, type Plugin } from "vite";

interface UpstreamRoute {
  readonly name: "management" | "prediction-gateway";
  readonly prefix: string;
  readonly upstream: URL;
  readonly maxBodyBytes: number;
  readonly timeoutMs: number;
  readonly allowedPaths: readonly RegExp[];
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function validateUpstreamUrl(raw: string, envName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${envName} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${envName} must use http or https`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${envName} must not contain credentials, query strings, or fragments`);
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error(`${envName} must specify only origin (scheme + host + port)`);
  }
  return parsed;
}

function sendProxyJson(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = JSON.stringify({ code, message, source: "proxy" });
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function forwardToUpstream(
  req: Connect.IncomingMessage,
  res: http.ServerResponse,
  route: UpstreamRoute,
  strippedTarget: string,
): void {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader)) {
    const declaredBytes = Number(contentLengthHeader);
    if (declaredBytes > route.maxBodyBytes) {
      sendProxyJson(
        res,
        413,
        "PROXY_PAYLOAD_TOO_LARGE",
        `Request body exceeds ${route.name} proxy limit (${route.maxBodyBytes} bytes)`,
      );
      req.resume();
      return;
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let abortedOrRejected = false;
  let upstreamReq: http.ClientRequest | null = null;
  let responseFinished = false;

  const cleanupBuffer = (): void => {
    chunks.length = 0;
  };

  const onClientClose = (): void => {
    if (!responseFinished) {
      abortedOrRejected = true;
      cleanupBuffer();
      upstreamReq?.destroy();
    }
  };

  res.on("finish", () => {
    responseFinished = true;
  });
  res.on("close", onClientClose);
  req.on("aborted", onClientClose);

  const onData = (chunk: Buffer): void => {
    if (abortedOrRejected) {
      return;
    }
    totalBytes += chunk.length;
    if (totalBytes > route.maxBodyBytes) {
      abortedOrRejected = true;
      cleanupBuffer();
      req.off("data", onData);
      sendProxyJson(
        res,
        413,
        "PROXY_PAYLOAD_TOO_LARGE",
        `Request body exceeds ${route.name} proxy limit (${route.maxBodyBytes} bytes)`,
      );
      req.resume();
      return;
    }
    chunks.push(chunk);
  };

  req.on("data", onData);

  req.on("error", () => {
    if (abortedOrRejected) return;
    abortedOrRejected = true;
    cleanupBuffer();
    sendProxyJson(res, 400, "PROXY_BAD_REQUEST", "Client request stream failed");
  });

  req.on("end", () => {
    if (abortedOrRejected || res.writableEnded) {
      cleanupBuffer();
      return;
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    cleanupBuffer();

    const outgoingHeaders: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === "host" || lower === "content-length") {
        continue;
      }
      if (value !== undefined) {
        outgoingHeaders[lower] = value;
      }
    }
    outgoingHeaders["host"] = route.upstream.host;
    if (body !== undefined) {
      outgoingHeaders["content-length"] = String(body.length);
    }

    let settled = false;
    const transport = route.upstream.protocol === "https:" ? https : http;
    upstreamReq = transport.request(
      {
        protocol: route.upstream.protocol,
        hostname: route.upstream.hostname,
        port: route.upstream.port || (route.upstream.protocol === "https:" ? 443 : 80),
        method: req.method ?? "GET",
        path: strippedTarget,
        headers: outgoingHeaders,
        timeout: route.timeoutMs,
      },
      (upstreamRes) => {
        if (settled || abortedOrRejected) {
          upstreamRes.resume();
          return;
        }
        const responseHeaders: http.OutgoingHttpHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase()) && value !== undefined) {
            responseHeaders[key] = value;
          }
        }
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
        upstreamRes.on("error", () => {
          settled = true;
          if (!res.writableEnded) {
            res.destroy();
          }
        });
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("timeout", () => {
      if (settled) return;
      settled = true;
      upstreamReq?.destroy();
      sendProxyJson(
        res,
        504,
        "UPSTREAM_TIMEOUT",
        `Upstream ${route.name} did not respond within ${route.timeoutMs}ms`,
      );
    });

    upstreamReq.on("error", () => {
      if (settled || abortedOrRejected) return;
      settled = true;
      sendProxyJson(
        res,
        502,
        "UPSTREAM_UNAVAILABLE",
        `Configured upstream ${route.name} is unavailable`,
      );
    });

    if (body !== undefined) {
      upstreamReq.write(body);
    }
    upstreamReq.end();
  });
}

function createSameOriginProxyPlugin(): Plugin {
  const managementUpstream = validateUpstreamUrl(
    process.env["ML_MANAGEMENT_UPSTREAM"] ?? "http://127.0.0.1:8000",
    "ML_MANAGEMENT_UPSTREAM",
  );
  const predictionUpstream = validateUpstreamUrl(
    process.env["ML_PREDICTION_UPSTREAM"] ?? "http://127.0.0.1:8001",
    "ML_PREDICTION_UPSTREAM",
  );

  const routes: readonly UpstreamRoute[] = [
    {
      name: "management",
      prefix: "/mgmt",
      upstream: managementUpstream,
      maxBodyBytes: 65_536, // 64 KiB
      timeoutMs: 30_000,
      allowedPaths: [
        /^\/api\/v1(?:\/|$)/,
        /^\/health\/(?:live|ready)$/,
        /^\/docs(?:\/|$)/,
        /^\/redoc$/,
        /^\/openapi\.json$/,
      ],
    },
    {
      name: "prediction-gateway",
      prefix: "/gateway",
      upstream: predictionUpstream,
      maxBodyBytes: 8_388_608, // 8 MiB
      timeoutMs: 60_000,
      allowedPaths: [
        /^\/api\/v1(?:\/|$)/,
        /^\/health\/(?:live|ready)$/,
        /^\/docs(?:\/|$)/,
        /^\/redoc$/,
        /^\/openapi\.json$/,
      ],
    },
  ];

  const attachProxy = (middlewares: Connect.Server, staticDistDir?: string): void => {
    middlewares.use((req, res, next) => {
      const rawUrl = req.url ?? "/";
      const queryIndex = rawUrl.indexOf("?");
      const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
      const search = queryIndex === -1 ? "" : rawUrl.slice(queryIndex);

      for (const route of routes) {
        if (pathname === route.prefix || pathname.startsWith(`${route.prefix}/`)) {
          const strippedPath = pathname.slice(route.prefix.length) || "/";
          const allowed = route.allowedPaths.some((pattern) => pattern.test(strippedPath));
          if (!allowed) {
            sendProxyJson(res, 404, "NOT_FOUND", "Unknown prefixed API route");
            return;
          }
          forwardToUpstream(req, res, route, `${strippedPath}${search}`);
          return;
        }
      }

      if (pathname === "/api" || pathname.startsWith("/api/")) {
        sendProxyJson(res, 404, "NOT_FOUND", "Unprefixed /api routes are not served here");
        return;
      }

      if (staticDistDir && pathname.startsWith("/assets/")) {
        const safeRel = pathname.replace(/^\/+/, "");
        const candidate = resolve(staticDistDir, safeRel);
        if (!candidate.startsWith(resolve(staticDistDir, "assets")) || !existsSync(candidate)) {
          sendProxyJson(res, 404, "ASSET_NOT_FOUND", "Static asset not found");
          return;
        }
      }

      next();
    });
  };

  return {
    name: "ml-same-origin-proxy",
    configureServer(server) {
      attachProxy(server.middlewares);
    },
    configurePreviewServer(server) {
      attachProxy(server.middlewares, resolve(process.cwd(), "dist"));
    },
  };
}

export default defineConfig({
  plugins: [react(), createSameOriginProxyPlugin()],
  server: {
    host: "127.0.0.1",
    port: Number(process.env["ML_FRONTEND_PORT"] ?? "5173"),
    strictPort: true,
  },
  preview: {
    host: "127.0.0.1",
    port: Number(process.env["ML_FRONTEND_PORT"] ?? "4173"),
    strictPort: true,
  },
});
