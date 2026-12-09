# Integration Robustness Qualification & Quick Start

Use this entry point to initialize, upgrade, qualify, troubleshoot, and hand off
the integrated Reference and Hybrid Compose ML System after IRH-PR01 through
IRH-PR04 and IRH-HF01. It indexes the authoritative deployment guides without
duplicating the full [Release 1 qualification playbook](release-1-final-qualification-playbook.md).

## 1. Supported scope and deployment profiles

Record each qualification scope independently; evidence in one scope never
substitutes for another.

| Scope | Authoritative guide | Owned local dependencies | External dependencies |
| --- | --- | --- | --- |
| Reference Compose | [README](../../README.md#reference-development-stack), [Interactive Setup](interactive-setup.md) | PostgreSQL 17, MLflow DB, RabbitMQ, Redis, MinIO, MLflow, Web | None (File Batch synthetic or approved local files) |
| Synthetic / Local Hybrid | [Hybrid Quick Start](hybrid-enterprise-compose-quickstart.md), [PostgreSQL Cutover](postgresql-identity-cutover.md) | PostgreSQL 17, RabbitMQ, Redis, Web | Synthetic config/pre-migration checks only; no bundled MLflow/MinIO |
| Actual Enterprise Hybrid | [Hybrid Quick Start](hybrid-enterprise-compose-quickstart.md), [Enterprise Qualification](enterprise-release-qualification.md) | PostgreSQL 17, RabbitMQ, Redis, Web | Approved external HTTPS MLflow + Databricks SQL Warehouse + immutable release image |
| Kubernetes / Release Qualification (MQR) | [Release Playbook](release-1-final-qualification-playbook.md), [K8s Acceptance](kubernetes-acceptance.md) | Disposable Minikube or enrolled cluster | Handled separately by MQR |

## 2. Prerequisites and workstation safety

- **Who / Where:** Developer or deployment operator on an unprivileged Linux or WSL2 host.
- **Required toolchain:** Git, Python 3.11 or 3.12 (base package for offline `init`;
  pinned `[dev,mongo,training,ebm,observability,databricks]` extras plus `torch==2.6.0` CPU
  wheel for full C2/C3 host verification), Docker Engine with Compose v2 (`!reset`/`!override`)
  and Buildx, Node.js 22.12+ with `npm`, and Playwright Chromium (`npx playwright install chromium`).
- **Required loopback ports:** `5000` (required by the bundled MLflow Host allowlist for C2/C3),
  `8000` / `8001` (manual Reference cold-start Management/Gateway host ports),
  `18010` / `18011` (C2 Management/Gateway), and `18080` (C1/C3 Nginx Web).
- **Non-destructive rules (mandatory):** Never run `docker system prune`, `docker volume prune`,
  or `docker builder prune` on a shared workstation; never stop unrelated containers; never use
  an existing user database or installation as a disposable fixture; run heavyweight Docker
  qualification stacks sequentially (one at a time).

## 3. Candidate, resource, and ownership preflight

Run from the repository checkout root (read-only; `mutation_performed=false`). Replace
`<CANDIDATE_SHA>` with the exact reviewed 40-hex Git commit SHA.

```sh
set -euo pipefail
CANDIDATE='<CANDIDATE_SHA>'
test "$(git rev-parse HEAD)" = "$CANDIDATE"
test -z "$(git status --porcelain)"

umask 077
PRIVATE_EVIDENCE="$(mktemp -d /tmp/irh-qualification.XXXXXXXX)"
export PRIVATE_EVIDENCE
git rev-parse HEAD > "$PRIVATE_EVIDENCE/candidate.txt"

uname -a
nproc && free -h && df -h . "$(docker info --format '{{.DockerRootDir}}')"
docker context ls
docker info --format 'CPUs={{.NCPU}} RAM={{.MemTotal}}'
docker system df
docker ps -a --format '{{.Names}} {{.Status}} {{.Ports}}'
ss -tlnH '( sport = :5000 or sport = :8000 or sport = :8001 or sport = :18010 or sport = :18011 or sport = :18080 )' || true
```

- **Expected output:** Clean checkout at exact `$CANDIDATE`, local Unix-socket Docker context,
  sufficient free RAM and Docker/artifact-mount disk capacity, and free loopback ports.
- **Stop condition:** Dirty checkout (use an isolated `git worktree add --detach` rather than
  deleting user files), remote or conflicting `DOCKER_HOST`/`DOCKER_CONTEXT`, occupied port `5000`,
  or insufficient free capacity.
- **Retain:** `$PRIVATE_EVIDENCE/candidate.txt` and host capacity snapshot (never reuse an
  existing report file path across runs).

## 4. Reference fresh initialization and cold start

- **Who / Where:** Developer on host checkout root.
- **Mutation:** Offline initialization creates private config files only; `docker compose up`
  creates only the selected project's containers and volumes.

1. **Offline initialization** (base package only; creates mode `0600` `.env.ml` with distinct
   bootstrap, migrator, runtime, and five scoped Identity passwords; no MongoDB dependency):
   ```sh
   python -m pip install -e .
   ml-system init --profile compose
   ```
   Follow [Interactive Setup](interactive-setup.md) for optional File Batch or Databricks overlays.
   For restricted networks, approved base mirrors, or private build CAs, follow
   [Enterprise Build Portability](enterprise-build-portability.md).
2. **Render and validate** without printing secrets (preserve the exact overlay order in
   [Compose Configuration & Mounts](compose-configuration-mounts.md#overlay-order-and-shared-storage)):
   ```sh
   project='<unique-reference-project>'
   docker compose --project-name "$project" --env-file .env.ml -f compose.ml.yaml config --quiet
   ```
3. **Cold start and verify readiness:**
   ```sh
   docker compose --project-name "$project" --env-file .env.ml -f compose.ml.yaml up --build -d
   docker compose --project-name "$project" --env-file .env.ml -f compose.ml.yaml ps -a
   ```
   Confirm `migrate` exited `0`, `minio-init` exited `0`, `postgres` / `mlflow-db` / `rabbitmq` /
   `mlflow` are healthy, and `management`, `gateway`, `relay`, `supervisor`, and `control` are up.
   Verify `GET http://127.0.0.1:8000/health/ready` and `GET http://127.0.0.1:8001/health/ready`.
4. **Provision role-separated accounts** (startup never creates accounts): run the scoped
   Operator `manage.py create-admin` command in [README](../../README.md#reference-development-stack)
   to bootstrap one tenant admin, then enroll distinct Source Manager, Data Scientist, Reviewer,
   Deployer, and Prediction-only accounts via `POST /api/v1/identity/register`.
5. **Runtime OpenAPI export and Web build** (when using `compose.ml.frontend.yaml`): export live
   contracts via `contract-export`, verify with
   `python scripts/export_openapi.py --verify-only --output-dir "$CONTRACTS_DIR" --require-verified-provenance`
   (setting `CONTRACTS_DIR` to the exported `bundle` path), then build and start `frontend`.
   Base Reference stacks with `ML_INGESTION_ENABLED=false` build cleanly without ingestion routes.
- **Stop condition:** Non-zero `migrate` exit, failed `/health/ready`, contract verification error,
  or unexpected container restarts.

## 5. Hybrid initialization and prebuilt-image boundaries

- **Who / Where:** Deployment operator on host checkout root.
- **Procedure:** Run `ml-system init --profile hybrid` and follow the authoritative
  [Hybrid Enterprise Compose Quick Start](hybrid-enterprise-compose-quickstart.md).
- **Mandatory topology check (read-only):** Run `hybrid --profile '*' config --services` and
  confirm the Hybrid project declares **no** `mlflow`, `mlflow-db`, `minio`, or `minio-init`
  services, uses an approved immutable `ML_RELEASE_IMAGE` digest for backend roles (no backend
  source build required), and isolates `roles/*.json` (`0600`) behind `runtime_<role>` secrets.
- **Stop condition:** Presence of bundled tracking/MinIO services, unapproved or placeholder
  image URI, mismatched `org.opencontainers.image.revision` label, or failed `qualify-mlflow`.

## 6. Existing local environment upgrade

Safe for existing Reference and Hybrid installations only when following the explicit non-destructive
sequence in [PostgreSQL Identity cutover](postgresql-identity-cutover.md#existing-local-application-volume):

```text
ml-system init (offline, preserves ML_DB_PASSWORD)
  -> python -m scripts.verify_local_upgrade (read-only, mutation_performed=false)
  -> operator review & backup / quiesce writers
  -> recreate postgres only (verify identical named volume & PGDATA)
  -> explicit 15-ml-identity.sh enrollment (only after ENROLLMENT_REQUIRED)
  -> one-shot migrate + grants
  -> python -m scripts.verify_local_upgrade (confirm READY, exit 0)
  -> resume runtime services
```

- **Stop condition:** Any `CREDENTIAL_MISMATCH` (exit `4`), `UNSAFE_ROLE_CONFIGURATION` (exit `3`),
  `TARGET_MISMATCH` (exit `2`), or `UNVERIFIED` (exit `20`). Never run enrollment to bypass a
  credential mismatch and never rotate persisted PostgreSQL passwords automatically.

## 7. Required IRH regression gates

Execute from the clean candidate checkout root (sequentially for Docker-backed scripts):

```sh
# Static, boundary, docs, manifest, and Compose rendering (read-only / offline)
python scripts/check_boundaries.py
python scripts/check_init.py
python scripts/check_ingestion.py
python scripts/check_deployment.py
python scripts/check_serving_runtime.py
python scripts/check_training_runtime.py
python scripts/check_k8s_acceptance.py
python scripts/check_docs.py
python scripts/update_manifest.py --check
python -m scripts.verify_init_compose

# Unit & frontend regression gates
# On a clean checkout, generate frontend API types from an exported contract bundle first
# (set CONTR_BUNDLE to the exported bundle/ directory produced by contract-export).
python -m pytest tests/ml/init_setup -q -rs
cd frontend && npm ci --no-audit --no-fund && ML_CONTRACTS_DIR="$CONTR_BUNDLE" npm run verify:codegen && npm run typecheck && npm test && npm run build && cd ..

# IRH-PR02 real-container policy reload & secret isolation (disposable project)
python -m scripts.verify_compose_policy_reload

# IRH-PR03 Catalog Discovery deadline, timeout, capacity, revocation & cancel harness
python -m scripts.qualify_catalog_runtime --output "$PRIVATE_EVIDENCE/catalog-runtime.json"

# IRH-PR04 PostgreSQL 17 fresh, legacy 0011->0012 upgrade, Hybrid, SCRAM & 17 negative scenarios
python -m scripts.qualify_local_upgrade --output "$PRIVATE_EVIDENCE/local-upgrade.json"
```

For IRH-PR01 private build-CA rejection checks, execute the synthetic PEM validation steps in
`.github/workflows/frontend-ci.yml` (`compose-build-ca` job) using `frontend/scripts/check-build-ca.mjs`
and `docker build --network=none --secret id=ml_build_ca,src=...`.

## 8. C1, C2, and C3 integrated lifecycle sequence

Execute **sequentially** on the clean checkout (wait for loopback port `5000` TCP `TIME-WAIT`
sockets to clear between C2 and C3 runs):

```sh
# 1. C1 — Browser Foundation (Reference cold start, OpenAPI export, Web, S01–S08)
python scripts/run_frontend_compose_e2e.py \
  --port 18080 --report-json "$PRIVATE_EVIDENCE/c1.json"

# 2. C2 — Public API Lifecycle (config render + S01–S20 EBM lifecycle)
python -m scripts.run_ebm_public_api_e2e \
  --check-config --report "$PRIVATE_EVIDENCE/c2-config.json"
python -m scripts.run_ebm_public_api_e2e \
  --report "$PRIVATE_EVIDENCE/c2.json" \
  --management-port 18010 --gateway-port 18011 --mlflow-port 5000

# 3. C3 — Full Browser Lifecycle (Catalog disabled)
python -m scripts.run_ebm_full_browser_e2e \
  --check-config --report "$PRIVATE_EVIDENCE/c3-disabled-config.json"
python -m scripts.run_ebm_full_browser_e2e \
  --report "$PRIVATE_EVIDENCE/c3-disabled.json" \
  --port 18080 --mlflow-port 5000 --observe-training

# 4. C3 — Full Browser Lifecycle (Catalog enabled with empty grants)
python -m scripts.run_ebm_full_browser_e2e \
  --check-config --empty-catalog --report "$PRIVATE_EVIDENCE/c3-enabled-config.json"
python -m scripts.run_ebm_full_browser_e2e \
  --empty-catalog --report "$PRIVATE_EVIDENCE/c3-enabled.json" \
  --port 18080 --mlflow-port 5000 --observe-training

# 5. C3 — Fresh-project repeatability (distinct project & resource identities)
python -m scripts.run_ebm_full_browser_e2e \
  --report "$PRIVATE_EVIDENCE/c3-repeat.json" \
  --port 18080 --mlflow-port 5000
```

Preserve raw runner reports unchanged. When all 65 owned browser lifecycle assertions pass, a
standalone C3 report records 65 `PASS` and 5 `NOT_RUN` (`C3-V09`, `C3-V10`, `C3-V67`, `C3-V69`,
`C3-V70`); any failing owned assertion records `FAIL` and fails the run. Independently collected
prerequisites (`C1`, `C2`, Playwright profile listing, policy/catalog/documentation checks) and
fresh-project repeatability remain separate evidence items and are never merged into raw C3 reports.
For a hosted exact-candidate run, use the [integrated qualification workflow and
profile instructions](release-1-final-qualification-playbook.md#2-engineering-and-reference-workflow-gates).
The FULL workflow covers the same disposable commands and retains their native report
semantics. Its same-source C1, C2, profile-isolation, policy, Catalog, documentation and
repeatability receipts support the independent C3 prerequisites. Keep the raw C3
checkpoint statuses unchanged. The synthetic Hybrid evidence from the upgrade runner
covers PostgreSQL, migration, configuration and drift. The SITE profile enrolls reviewed
production-shaped and enterprise evidence separately.

For training failure diagnosis only, use `scripts/qualify_ebm_training_runtime.py` as documented
in [C3 acceptance](../frontend/full-browser-lifecycle-acceptance.md#diagnose-training-ownership-in-an-isolated-runtime).

## 9. Enterprise qualification prerequisites

Do **not** contact enterprise MLflow, Databricks, or corporate registries without explicit owner
approval covering: host/project identity, immutable candidate image digest, CA bundle, external
MLflow URI with distinct writer/reader credentials (`bootstrap.deployment_cli qualify-mlflow`),
Databricks SQL Warehouse connection and scoped discovery/extraction grants, approved test data,
and retention/cleanup policy. When unavailable, record enterprise site gates as `BLOCKED` or
`NOT_RUN` rather than substituting local File Batch or bundled MLflow evidence.

## 10. Troubleshooting diagnostic matrix

Collect only sanitized, bounded diagnostics. Never print raw passwords, full DSNs, Bearer tokens,
signed artifact URLs, or unrestricted environment dumps.

| Failure family | Operator check (read-only) | Required sanitized evidence | Stop / recovery action |
| --- | --- | --- | --- |
| Image pull / build failure | Inspect BuildKit stage log and `docker image inspect` | Builder stage, base image ref, proxy/CA disposition | Fix mirror/proxy/auth per [Build Portability](enterprise-build-portability.md); do not disable TLS |
| Private CA failure | `openssl crl2pkcs7 -nocrl -certfile "$CA" -out /dev/null` and `node frontend/scripts/check-build-ca.mjs "$CA"` | PEM validation error, certificate-only check | Supply valid certificate-only PEM bundle without private keys |
| PostgreSQL startup failure | `docker compose ps -a`, `docker inspect` mounts/env, `verify_local_upgrade` | Container exit code, mount volume name, `PGDATA`, bootstrap auth status | Verify named volume and permissions (`0755`/`0644` enrollment mounts); never delete volume |
| Missing PostgreSQL role | `python -m scripts.verify_local_upgrade ...` | `ENROLLMENT_REQUIRED`, 7-role inventory, bootstrap-owned count | Back up, quiesce writers, run explicit `15-ml-identity.sh`, then `migrate` |
| Credential mismatch | `python -m scripts.verify_local_upgrade ...` | `CREDENTIAL_MISMATCH`, failing role name (never password value) | Stop; reconcile credentials via operator-approved procedure; no auto-rotation |
| Catalog timeout | Inspect Nginx/Management structured logs (`catalog.discovery.completed`) and browser state | Failing layer (80 s SQL / 90 s provider / 110 s Nginx / 130 s browser), `elapsed_ms`, `outcome` | Verify warehouse startup/health and capacity (`2` per Management process); see [Source Management](../runtime-source-management.md#catalog-discovery-deadline-contract) |
| Policy denial | Compare `GET /api/v1/identity/me` `user_id`/`tenant_id` against mounted policy JSON | Sanitized HTTP `403`/`400` code, actor ID, scope | Update policy via atomic `os.replace` inside mounted config dir; verify live reload |
| Dataset artifact unavailable | Inspect `docker inspect` mounts on `management`, `ingestion-worker`, `dataset-build-worker` | Snapshot & dataset SHA-256 digests, effective `/app/var` host source | Align single canonical `ML_RUNTIME_ROOT` and runtime UID/GID per [Compose Mounts](compose-configuration-mounts.md) |
| MLflow transport failure | Query SQL `mlflow_tracking_operations` (read-only) and Supervisor/Control logs | Failure stage, dispatch outcome, run ID, `FINISH` state (`PENDING`/`DONE`/`BLOCKED`) | Follow [Dependency Recovery](../dependency-recovery.md); stop rollout on `BLOCKED` |
| MinIO storage full | Check `df -h` on Docker/MinIO mount and C3 `artifact_storage` probe | Actual `XMinioStorageFull` rejection and measured free bytes | Provision sufficient artifact-mount capacity; do not run `docker prune` on shared host |
| Training stalled | Inspect attempt heartbeat/phase via `GET .../attempts` or `--observe-training` | Exact `attempt_id`, heartbeat timestamp, ownership/reconciliation count | Allow bounded stale recovery or inspect compute container OOM/PID limits |
| Gateway unavailable | Check `GET /gateway/health/ready`, active SQL route, and Control/Gateway namespace | Active generation, route revision, Control/Gateway container states | Follow [Control/Gateway recovery](day1-deployment-runbook.md#重建-control-與-gateway) and verify post-recovery prediction |
| Frontend contract mismatch | `python scripts/export_openapi.py --verify-only --output-dir "$CONTRACTS_DIR" --require-verified-provenance` | Candidate SHA, `management`/`prediction` SHA-256 digests, provenance status | Re-export contracts from running candidate and rebuild Web with `--build-context` |
| Resource exhaustion | `free -h`, `docker stats --no-stream`, `docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}}'` | Measured memory peaks, disk free space, `OOMKilled` flag, abnormal exit codes | Run stacks sequentially or move to higher-capacity host; never label limits as usage |

## 11. Evidence interpretation, cleanup, and MQR handoff

- **Dispositions:** Use `PASS` (verified with exact-candidate evidence), `FAIL` (mandatory check
  failed), `BLOCKED` (prerequisite, authorization, or environment dependency unavailable), and
  `NOT_RUN` (not executed). Never merge `FAIL`, `BLOCKED`, or `NOT_RUN` into a pass count, and
  never label historical or dirty-worktree runs as exact-clean-candidate proof.
- **Scoped cleanup:** Every disposable project (`ml-fe-spike-*`, `ml-c2-*`, `ml-c3-*`, `ml-upg-*`,
  `ml-catalog-qual-*`, `ml-mount-regression-*`) must verify zero leftover containers, volumes,
  and networks via `docker ps -a`, `docker volume ls`, and `docker network ls`.
- **MQR handoff:** Transfer verified exact-candidate Reference and local Hybrid evidence, plus
  all remaining enterprise site gates, CI dispatch artifacts (`qualify_public_api=true`,
  `qualify_shared_runtime=true`), and open Kubernetes acceptance items (including inherited
  Kubernetes training-fault qualification) into the formal
  [Release 1 final qualification playbook](release-1-final-qualification-playbook.md).
