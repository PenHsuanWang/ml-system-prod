# Enterprise build portability

Deployment configuration paths, shared runtime storage and policy updates are documented in [Compose configuration and mounts](compose-configuration-mounts.md).

From the checkout root, use [Interactive Setup](interactive-setup.md) to prepare the Reference or Hybrid environment. Reference developers can use `docker compose --env-file .env.ml -f compose.ml.yaml up --build -d` with the public image and package defaults. Use the same overlay order as the selected profile. A current Docker Engine with BuildKit and Compose v2 is required. The frontend uses the builder's embedded Dockerfile parser, including `RUN --mount` and `COPY --from` with a named build context. Keep the existing Compose version requirements for `!reset` and `!override`.

## Build inventory

| Entry point | Dockerfile / target | Default base | Package access | Configuration |
| --- | --- | --- | --- | --- |
| Reference migration, Management, Gateway and Relay | `Dockerfile.ml` / `api` | `python:3.12-slim` | APT and pip | `ML_PYTHON_BASE_IMAGE` |
| Reference Supervisor and Control | `Dockerfile.ml` / `training` | `api` | PyTorch CPU index and pip | `ML_PYTHON_BASE_IMAGE` |
| Reference ingestion worker and Catalog-enabled Management | `Dockerfile.ml` / `ingestion` | `api` | pip, Databricks dependencies | `ML_PYTHON_BASE_IMAGE` |
| Reference Dataset Build | `Dockerfile.ml` / `ebm` | `training` | pip, SciPy | `ML_PYTHON_BASE_IMAGE` |
| Reference acceptance and Reference frontend export | `Dockerfile.ml` / `acceptance` | `training` | APT and pip | `ML_PYTHON_BASE_IMAGE` |
| Hybrid and independent CI exporter | `Dockerfile.ml` / `contract-export` | `api` | Inherited APT and pip | `ML_PYTHON_BASE_IMAGE` |
| Ingestion container CI | `Dockerfile.ml` / `ingestion-test` | `ingestion` | pip and developer dependencies | `PYTHON_BASE_IMAGE` |
| Kubernetes and release builds | `Dockerfile.ml` / `production`, `k8s-acceptance` | `ebm`, `production` | APT and pip, inherited PyTorch | `PYTHON_BASE_IMAGE`, existing `ML_RELEASE_CODE_REVISION` |
| Independent Serving image | `Dockerfile.ml` / `serving` | `python:3.12-slim` | PyTorch CPU index and pip | `PYTHON_BASE_IMAGE` |
| Reference and Kubernetes artifact infrastructure | `Dockerfile.minio` / `server`, `client` | `golang:1.26.10-alpine`, `alpine:3.23` | APK, Go modules and checksum database, Git fallback | `ML_GO_BASE_IMAGE`, `ML_ALPINE_BASE_IMAGE` in Compose or unprefixed build args |
| Reference and Kubernetes test tracker | `Dockerfile.mlflow` / default | `python:3.12-slim` | pip | `ML_PYTHON_BASE_IMAGE` in Compose or `PYTHON_BASE_IMAGE` directly |
| Reference and Hybrid Web | `frontend/Dockerfile` / `runtime` | `node:22-alpine`, `nginxinc/nginx-unprivileged:1.27-alpine` | npm, verified contract bundle | `ML_NODE_BASE_IMAGE`, `ML_NGINX_BASE_IMAGE` in Compose or unprefixed build args |

Reference and Hybrid use `ML_POSTGRES_IMAGE` (`postgres:17`), `ML_RABBITMQ_IMAGE` (`rabbitmq:4.4-management` in Reference, `rabbitmq:4.4` in Hybrid) and `ML_REDIS_IMAGE` (`redis:7`). The PostgreSQL override also applies to the Reference MLflow database. Image variables are optional. Use an approved equivalent OS, CPU architecture, software version and entrypoint, ideally an approved digest reference. In particular, mirror the selected RabbitMQ variant and use the unprivileged Nginx image with its entrypoint scripts, template expansion and writable temporary directory contract. The Web image runs as UID 101 on port 8080 with a read-only filesystem in Compose.

## Restricted-network setup

1. Configure the Docker daemon's registry proxy, registry CA and supported mirrors through the site's Docker administration procedure. Configure the selected BuildKit builder's registry mirrors and trust separately if it runs outside the daemon. The Docker client must also be able to authenticate to the approved registry. Build args cannot fix a registry handshake before `FROM` is resolved.
2. Export approved base references in the build shell or supply them through the existing Compose environment files. For example, set `ML_PYTHON_BASE_IMAGE=registry.example.invalid/mirror/python:3.12-slim`. Verify that the selected builder can resolve the approved images and the Docker daemon can pull infrastructure images. Keep private registry credentials in the approved Docker credential store.
3. Set `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and their lowercase counterparts in the build shell as required by the tools. Keep the pairs consistent. The Compose build mappings forward these predefined BuildKit arguments by name. Do not add them to service environments. For authenticated proxies, use private session environment injection or the protected Docker client proxy configuration. The latter can also inject runtime container proxy variables. Prefer the shell inputs for Compose when runtime proxy policy differs. Do not type credentials into commands, commit them, run with shell tracing, or publish rendered Compose or Bake output.
4. Use approved repositories and keep package integrity and TLS verification enabled. When a site needs HTTPS for APT, use mirrored bases with approved HTTPS APT sources already configured. An HTTP proxy alone cannot configure registry trust or replace package-source settings. Runtime MLflow and other external-service trust use their existing configuration and do not use the build CA.

With shell proxy and image inputs configured, both `docker compose --env-file .env.ml -f compose.ml.yaml build` and `docker compose --env-file .env.ml -f compose.ml.yaml up --build -d` use the same build mappings. Neither needs host networking. Site-specific network changes belong to the approved builder configuration.

### Private build CA

If intercepted HTTPS requires additional trust, obtain a PEM **certificate-only bundle** from the approved trust administrator. Include the public and approved site roots required by all package endpoints. Store it outside the checkout, outside build contexts, and under restricted host permissions. Use `openssl crl2pkcs7 -nocrl -certfile "$ca_bundle" -out /dev/null` to check PEM encoding before handing it to Docker. Approve the identity and validity of the roots separately. No CA secret is needed for public-network builds.

Pass the private file as the optional BuildKit secret `ml_build_ca`. Each build checks that the input contains only parseable PEM certificates and whitespace. Malformed certificate blocks and private key material are rejected before package access. Python package steps validate the PEM and scope it to pip `PIP_CERT` and OpenSSL `SSL_CERT_FILE`. APT HTTPS uses `Acquire::https::CaInfo`. Npm adds the validated roots using `NODE_EXTRA_CA_CERTS`. MinIO mounts the input at APK's `/etc/apk/ca.pem` and uses it for Go `SSL_CERT_FILE` and Git `GIT_SSL_CAINFO`. APK HTTPS and Go's checksum database and package integrity checks stay in effect. The MinIO build compiles the validator offline using its existing Go base and mounts the static binary for package steps. Alpine can validate the input before its first APK download, without installing a trust tool or carrying the validator into the final image. If a site's base lacks the required trust facilities, obtain an approved compatible base. Any site-specific trust shipped by a base image is an explicit site approval decision. The build secret itself is never copied into image layers or projected into runtime containers.

For a direct build from the checkout root, let the shell supply the proxy values without expanding them on the command line. Use `--no-cache` when qualifying a private CA or after changing it. Secret contents do not invalidate BuildKit cache entries.

```bash
# ca_bundle is the absolute private file path, supplied by the operator.
docker build --no-cache --secret "id=ml_build_ca,src=$ca_bundle" \
  --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY \
  --build-arg http_proxy --build-arg https_proxy --build-arg no_proxy \
  --build-arg "PYTHON_BASE_IMAGE=$ML_PYTHON_BASE_IMAGE" \
  -f Dockerfile.ml --target api -t ml-api:local .
```

Omit the image arg to use the public base. Omit the secret and cache override for ordinary builds. Use the full checked-out source revision with the existing `ML_RELEASE_CODE_REVISION` build arg for `production` and `k8s-acceptance`.

With Compose v2 supporting `build --print`, build through the same effective configuration and attach the CA only to build targets. Use a private path without commas and stream the build plan directly to Buildx. Run from the checkout root with the selected profile, environment files and overlays. This example builds Reference images and then starts them using the existing service graph.

```bash
set -o pipefail
reference=(docker compose --env-file .env.ml -f compose.ml.yaml)
"${reference[@]}" build --print | docker buildx bake -f - --no-cache --load \
  --set "*.secret=type=file,id=ml_build_ca,src=$ca_bundle"
"${reference[@]}" up --no-build -d
```

Private CA builds use `up --no-build` after baking. Use any service list after `build --print` and activate the appropriate profiles. For Hybrid, build the exporter first and build the Web image only after the bundle exists. The build plan carries the existing Compose image tags and the named `contracts` context.

## Frontend development and Web image

Follow the [frontend integration contract](../frontend/integration-contract.md) to start the selected backend and export its OpenAPI bundle. Verify the bundle with `python scripts/export_openapi.py --verify-only --output-dir "$ML_CONTRACTS_DIR"` from the checkout root. Set `ML_CONTRACTS_DIR` to the absolute bundle location and use `--require-verified-provenance` for release evidence. The independently built Web consumes that verified bundle through `--build-context "contracts=$ML_CONTRACTS_DIR"`. For a proxy or CA, use the same predefined args and private secret described above. Pass `NODE_BASE_IMAGE` and `NGINX_BASE_IMAGE` for direct overrides. For local frontend development with the bundle available, run:

```bash
cd frontend
npm ci --no-audit --no-fund
npm run generate:api
npm run verify:codegen
npm run typecheck
npm test
npm run build
```

The generated DTO modules are derived from the verified bundle. Use the generator when the contract changes.

## Prebuilt application images

Use the existing [external-service](day1-deployment-runbook.md) or [Hybrid](hybrid-enterprise-compose-quickstart.md) profile. Set `ML_RELEASE_IMAGE` to the approved registry `image@sha256:` manifest reference, `ML_IMAGE_DIGEST` to its actual manifest digest, and `ML_CODE_REVISION` to the full reviewed Git revision. After pulling, check the recorded repository digest and revision label as described in the Quick Start. The existing production entrypoint validates the deployment identity. A local image ID is separate from the registry manifest digest.

A registry mirror of a base image supplies build inputs. A prebuilt release image supplies the complete application roles. Hybrid uses the prebuilt backend and still builds the independent exporter and Web with its verified contract context. Render the profile with `config --quiet` without printing private values. The repository's `python -m scripts.verify_init_compose` uses synthetic inputs to verify defaults, alternate images, build-only proxy args, and the effective runtime models. Site network and trust qualification requires execution on the approved builder.
