# Independent multi-stage Frontend Web image.
#
# Authoritative OpenAPI contract and provenance verification MUST run BEFORE
# invoking docker build, using the repository's Python exporter:
#   python scripts/export_openapi.py --verify-only --output-dir var/contracts [--require-verified-provenance]
#
# Pass the verified bundle explicitly via BuildKit named context:
#   docker build --build-context contracts=var/contracts -f frontend/Dockerfile frontend

ARG NODE_BASE_IMAGE=node:22-alpine
ARG NGINX_BASE_IMAGE=nginxinc/nginx-unprivileged:1.27-alpine
FROM ${NODE_BASE_IMAGE} AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=secret,id=ml_build_ca \
    --mount=type=bind,source=scripts/check-build-ca.mjs,target=/tmp/check-build-ca.mjs \
    if [ -e /run/secrets/ml_build_ca ]; then \
        node /tmp/check-build-ca.mjs /run/secrets/ml_build_ca || exit 1; \
        export NODE_EXTRA_CA_CERTS=/run/secrets/ml_build_ca; \
    fi \
    && npm ci --no-audit --no-fund

COPY tsconfig.json vite.config.ts index.html auth-client.ts ./
COPY scripts ./scripts
COPY src ./src

# Explicit controlled contract bundle input (fails closed on missing, mismatched,
# role-swapped, or external-$ref schemas).
COPY --from=contracts / /contracts

RUN node scripts/generate-api.mjs --contracts-dir /contracts --verify-determinism \
 && npm run typecheck \
 && npm run build

FROM ${NGINX_BASE_IMAGE} AS runtime
ENV ML_MANAGEMENT_UPSTREAM=management:8000 \
    ML_PREDICTION_UPSTREAM=control:8001 \
    NGINX_ENVSUBST_OUTPUT_DIR=/tmp/nginx-conf.d \
    NGINX_ENVSUBST_FILTER=ML_

COPY nginx/nginx.conf /etc/nginx/nginx.conf
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY nginx/05-ensure-runtime-dirs.sh /docker-entrypoint.d/05-ensure-runtime-dirs.sh
COPY --from=build /app/dist /usr/share/nginx/html

USER root
RUN chmod 0755 /docker-entrypoint.d/05-ensure-runtime-dirs.sh \
 && rm -f /etc/nginx/conf.d/default.conf \
 && chown -R 101:101 /usr/share/nginx/html
USER 101

EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
