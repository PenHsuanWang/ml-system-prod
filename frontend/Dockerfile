# syntax=docker/dockerfile:1.7
# Independent multi-stage Frontend Web image.
# Requires an explicit verified OpenAPI contract bundle passed via BuildKit named context:
#   docker build --build-context contracts=var/contracts -f frontend/Dockerfile frontend

FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json vite.config.ts index.html auth-client.ts ./
COPY scripts ./scripts
COPY src ./src

# Explicit controlled contract bundle input (fails closed if missing or digest-mismatched).
COPY --from=contracts / /contracts

ARG REQUIRE_VERIFIED_PROVENANCE=false
RUN if [ "$REQUIRE_VERIFIED_PROVENANCE" = "true" ]; then \
      node scripts/generate-api.mjs --contracts-dir /contracts --verify-determinism --require-verified-provenance; \
    else \
      node scripts/generate-api.mjs --contracts-dir /contracts --verify-determinism; \
    fi \
 && npm run typecheck \
 && npm run build

FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime
ENV ML_MANAGEMENT_UPSTREAM=management:8000 \
    ML_PREDICTION_UPSTREAM=control:8001 \
    NGINX_ENVSUBST_OUTPUT_DIR=/tmp/nginx-conf.d

COPY nginx/nginx.conf /etc/nginx/nginx.conf
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html

# Read-only compatible config directory rendered by nginx-unprivileged entrypoint.
USER root
RUN mkdir -p /tmp/nginx-conf.d && chown -R 101:101 /tmp/nginx-conf.d /usr/share/nginx/html
USER 101

EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
