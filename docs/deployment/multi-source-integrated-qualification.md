# Multi-source integrated qualification guide

This guide defines the reproducible qualification procedure for the governed
multi-source Data Ingress Extension (File Batch, Databricks, Oracle SQL, and
S3-compatible providers) through canonical Raw Snapshots, cross-provider EBM
Dataset Build, CPU model training, governance, deployment, and Gateway
prediction.

It extends [multi-source provider enrollment](multi-source-provider-enrollment.md),
[release 1 final qualification playbook](release-1-final-qualification-playbook.md),
and [enterprise release qualification](enterprise-release-qualification.md)
without replacing or renumbering the existing MQR `G01`–`G30` release gates.

## Qualification levels and MQR gate mapping

DIE-PR06 uses `Q0`–`Q6` as a reporting overlay to keep controlled, container,
cluster, live-provider, and site evidence strictly distinguishable:

| Level | Scope | Mapped existing MQR gates |
|---|---|---|
| `Q0` | Static contracts, typing, boundaries, docs, manifest, and unit tests | `G02`, `G04`, `G05`, `G28` |
| `Q1` | Controlled Oracle/S3 SDK, security, approval, and Native Discovery tests | `G04`, `G05`, `G06` |
| `Q2` | Isolated Docker Backend Stack (`--require-stack`), provider-enabled Compose, and browser E2E | `G03`, `G06`, `G08`, `G09`, `G10`, `G11`, `G17`, `G18` |
| `Q3` | Reference governed Kubernetes acceptance and provider-enabled K8s runtime isolation | `G07`, `G15`, `G16`, `G17`, `G18` |
| `Q4` | Approved external live providers (Oracle, MinIO, AWS S3, Databricks) | Provider-specific live compatibility prerequisites |
| `Q5` | Production-shaped and enterprise target-site qualification (`k8s_production.py`, `SITE` profile) | `G12`–`G14`, `G19`–`G25`, `G27` |
| `Q6` | Exact-candidate release aggregation and explicit owner release approval | Final release sign-off (`RELEASE_NO_GO` until all mandatory gates pass) |

A passing `Q0` or `Q1` suite does not prove container startup (`Q2`), cluster
enforcement (`Q3`), remote wire-protocol compatibility (`Q4`), or enterprise
site readiness (`Q5`).

## Architecture and lineage flow

```mermaid
flowchart LR
  O["Oracle SQL (oracle-sql)"] --> RS["Authoritative Raw Snapshots (JSONL + Manifest Digest)"]
  S["S3-compatible (s3-object)"] --> RS
  F["File Batch / Databricks"] --> RS
  RS --> DB["EBM Dataset Build (ebm-dataset-builder v1.0.0 / v1.1.0)"]
  DB --> DV["Immutable DatasetVersion + Content Digest"]
  DV --> TR["Real CPU EBM Training + MLflow Tracking"]
  TR --> EV["Independent Evaluation + Reviewer Approval"]
  EV --> DP["Deployment Generation + Active Route Revision"]
  DP --> PR["Gateway Prediction Receipt + Provenance"]
```

```mermaid
flowchart TD
  AC["Acquisition Metadata & Policy"] --> M["Management (non-root)"]
  AC --> W["Ingestion Worker (non-root)"]
  AS["Acquisition Secrets (read-only)"] --> W
  DC["Discovery Config, Policy & Secrets (read-only)"] --> M
  M -. "Acquisition secrets unavailable" .-> AS
  W -. "Discovery material unavailable" .-> DC
```

## Host and storage preflight

Run bounded diagnostics before heavyweight container campaigns:

```sh
df -h
df -i
docker info --format '{{.DockerRootDir}}'
docker system df
```

Distinguish host workspace capacity, Docker VM storage capacity, missing
daemons/CLIs, hosted Actions scheduling/billing restrictions, and product
failures. Remove only confirmed disposable task-owned resources; never run
unrestricted `docker system prune` or delete unrelated volumes.

## QA execution checklist

Execute heavyweight stages sequentially on resource-constrained hosts and
preserve JUnit/JSON evidence outside disposable runtime directories.

### 1. Baseline source checks and contracts (`Q0` / `Q1`)

Verify exact hash-pinned provider SDKs (`oracledb==3.4.2`, `boto3==1.42.42`,
`botocore==1.42.42`) and run repository checks:

```sh
python -m pip install --require-hashes -r requirements-providers.lock
python -m pip check
python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py
python scripts/check_init.py
python scripts/check_ingestion.py
python scripts/check_k8s.py
python scripts/check_k8s_acceptance.py
python scripts/check_boundaries.py
python scripts/check_deployment.py
python scripts/check_serving_runtime.py
python scripts/check_training_runtime.py
python scripts/check_ebm_typing.py
python scripts/check_docs.py
python scripts/update_manifest.py --check
```

Run SQLite and PostgreSQL contract suites (`tests/ml`, `tests/test_boundaries.py`,
`tests/test_summarize_qualification.py`), Interactive Init (`tests/ml/init_setup`),
and Compose model rendering (`python -m scripts.verify_init_compose`). On macOS
development hosts, set `TMPDIR=/private/tmp` so `/var -> /private/var` symlinks
do not trip `PrivateFiles` symlink guards, and execute Linux-kernel tests
(`renameat2(RENAME_NOREPLACE)`, `os.pidfd_open`) inside a Linux container.

### 2. Full Docker Backend Stack (`Q2`)

On a Linux host or runner with sufficient Docker storage (at least 16 GiB free
capacity floor), run the exact `backend-stack` procedure from
`.github/workflows/ml-ci.yml` using `compose.ml.yaml`,
`compose.ml.acceptance.yaml`, `scripts/prepare_backend_acceptance.py`, and
`scripts/verify_ml_acceptance.py --require-stack`.

Mandatory acceptance gate:

- Status: `FUNCTIONAL_BACKEND_ACCEPTED`
- `Failures: 0`, `Errors: 0`, `Skipped: 0`
- Existing EBM Live E2E passes
- Four external live provider cases remain deselected in `EXTERNAL_PROVIDER_CASES`
- Host-only Compose model cases remain in `SEPARATE_QUALIFICATIONS`

### 3. Provider-enabled Docker Compose runtime (`Q2`)

Qualify both Compose configuration rendering and actual running containers:

```sh
python -m pytest tests/ml/init_setup/test_provider_compose_deployment.py -v
python -m scripts.qualify_provider_compose_runtime \
  --image <prebuilt-provider-image> \
  --output var/acceptance/provider-compose-runtime.json
```

The runtime script generates a real provider-enabled project through
`bootstrap.init_config` and `bootstrap.init_providers` without hand-editing,
starts `postgres`, `migrate`, `management`, and `ingestion-worker`, verifies
non-root UID/GID, read-only regular-file mounts, pinned SDK versions, role
credential isolation, readiness, Management HTTP APIs, and container CPU/RSS,
and tears down all owned containers and volumes on exit.

### 4. Kubernetes governed and provider-enabled runtime (`Q3`)

1. Run offline foundation and production site-generation checks:

```sh
python -m pytest tests/ml/k8s tests/k8s -q
```

2. On a cluster-enabled host with the supported Minikube configuration, run
   `.github/workflows/k8s-acceptance.yml` (governed lifecycle and fault
   scenarios).
3. Deploy a provider-enabled production-shaped site generated by
   `python -m scripts.k8s_production --input <site-input> --output <site-out>`
   and verify live pod isolation against an explicitly named context and
   namespace:

```sh
python -m scripts.verify_k8s_provider_runtime \
  --context "$APPROVED_CONTEXT" \
  --namespace "$APPROVED_NAMESPACE" \
  --capability oracle-acquisition \
  --capability oracle-discovery \
  --capability s3-acquisition \
  --capability s3-discovery \
  --output var/acceptance/k8s-provider-runtime.json
```

Manifest presence of `NetworkPolicy` resources does not prove CNI runtime
enforcement; record whether the active network plugin enforces egress rules.

### 5. Cross-provider Data-to-ML lifecycle and operational reliability (`Q1` / `Q2`)

Execute on Linux (or inside a Linux Python 3.12 container with CPU PyTorch 2.6.0
and pinned provider SDKs):

```sh
python -m pytest -v \
  tests/ml/integration/test_multi_source_lifecycle.py \
  tests/ml/integration/test_multi_source_operations.py
```

This suite qualifies:

- `DATA-01` (File Batch), `DATA-02` (Controlled Oracle), `DATA-03` (Controlled S3)
  convergence onto the same Raw Snapshot and EBM Dataset Build contracts.
- `DATA-04` (Controlled Oracle FDC + Controlled S3 Wafer) through governed
  Management HTTP APIs, cross-provider EBM Dataset Build (`ebm-dataset-builder`
  v1.1.0), real CPU EBM training, independent evaluation
  (`engineering-test-only-v1`), five-role separation of duties, deployment
  admission, HTTP Serving prediction, complete immutable lineage, and a fresh
  isolated repeat run.
- Negative authorization, stale template digest, revoked policy, disabled
  source, S3 content mismatch, unsupported Oracle column kind, and mismatched
  Dataset Build manifest digest rejection.
- Operational credential/CA rotation, S3 discovery cursor TTL expiry / restart /
  policy revocation / cross-tenant rejection, and bounded acquisition limits.

### 6. Browser and OpenAPI contract verification (`Q2`)

```sh
npm --prefix frontend run verify:codegen
npm --prefix frontend run typecheck
npm --prefix frontend run build
npm --prefix frontend test
```

Run the five Native Discovery Chromium flows against
`tests.ml.catalog.native_browser_fixture` with
`PLAYWRIGHT_E2E_PROFILE=native-discovery`.

## External live provider operator handoff (`Q4`)

All live provider tests are opt-in and require independently approved read-only
synthetic fixtures with verified TLS and separate discovery/acquisition
principals. Never commit real credentials or private endpoints.

### Oracle acquisition and discovery

Synthetic private acquisition fixture (`0600`, owner-only):

```json
{
  "connection": {
    "reference": "oracle-ro",
    "host": "oracle-fixture.example.test",
    "port": 2484,
    "service": "APP",
    "username": "DIE_ACQ_RO",
    "password_file": "/private/oracle/acq-password",
    "ca_file": "/private/oracle/ca.pem"
  },
  "template": {
    "reference": "synthetic-rows",
    "connection_ref": "oracle-ro",
    "owner": "APPROVED",
    "table": "SYNTHETIC_ROWS",
    "columns": [{"name": "ID", "field": "id", "kind": "integer"}],
    "order_by": ["ID"],
    "scn": 123456
  },
  "expected_records": 32,
  "expected_content_digest": "<64-hex-sha256>"
}
```

```sh
DIE_ORACLE_LIVE_CONFIG="$APPROVED_ORACLE_ACQUISITION_FIXTURE" \
  python -m pytest tests/ml/ingestion/oracle/test_oracle_live.py::test_live_oracle_enrolled_read_only_fixture -v

DIE_LIVE_ORACLE_DISCOVERY="$APPROVED_ORACLE_DISCOVERY_FIXTURE" \
  ML_CATALOG_ORACLE_ENABLED=true \
  ML_CATALOG_ORACLE_CONNECTIONS_FILE="$APPROVED_ORACLE_DISC_CONNECTIONS" \
  ML_CATALOG_ORACLE_POLICY_FILE="$APPROVED_ORACLE_DISC_POLICY" \
  python -m pytest 'tests/ml/catalog/test_native_discovery_sdk.py::test_opt_in_live_native_discovery[oracle]' -v
```

### MinIO and AWS S3 acquisition and discovery

Record MinIO and AWS S3 results separately; MinIO compatibility does not prove
AWS S3 compatibility. Use verified TLS and least-privilege IAM principals with
no ambient `AWS_*` credential fallback.

Synthetic private acquisition fixture (`0600`, owner-only):

```json
{
  "connection": {
    "reference": "s3-ro",
    "endpoint_url": "https://s3-fixture.example.test:9000",
    "region": "us-east-1",
    "addressing_style": "path",
    "principal": "die-acq-reader",
    "access_key_id_file": "/private/s3/acq-key-id",
    "secret_access_key_file": "/private/s3/acq-secret-key",
    "ca_file": "/private/s3/ca.pem"
  },
  "template": {
    "reference": "live-sample",
    "connection_ref": "s3-ro",
    "bucket": "die-live-bucket",
    "key": "equipment/live-sample.jsonl",
    "revision_mode": "content",
    "expected_sha256": "<64-hex-sha256>"
  },
  "content_sha256": "<64-hex-sha256>"
}
```

```sh
DIE_S3_LIVE_CONFIG="$APPROVED_S3_ACQUISITION_FIXTURE" \
  python -m pytest tests/ml/ingestion/s3/test_s3_live.py::test_enrolled_live_object -v

DIE_LIVE_S3_DISCOVERY="$APPROVED_S3_DISCOVERY_FIXTURE" \
  ML_CATALOG_S3_ENABLED=true \
  ML_CATALOG_S3_CONNECTIONS_FILE="$APPROVED_S3_DISC_CONNECTIONS" \
  ML_CATALOG_S3_POLICY_FILE="$APPROVED_S3_DISC_POLICY" \
  python -m pytest 'tests/ml/catalog/test_native_discovery_sdk.py::test_opt_in_live_native_discovery[s3]' -v
```

### Databricks live qualification

Preserve the existing protected Databricks qualification path:

```sh
python -m pytest tests/ml/ingestion/test_databricks_live.py -v
```

## Hosted CI and DMA-PR02 boundaries

- Authorized hosted exact-candidate qualification uses the existing integrated
  workflow:

```sh
gh workflow run mvp-qualification.yml \
  --ref "$FEATURE_REF" \
  -f profile=FULL \
  -f candidate="$CANDIDATE"
```

- Do not dispatch overlapping campaigns or alter billing/runner tiers without
  owner authorization.
- MLflow OAuth M2M runtime enrollment (DMA-PR02) remains a separate workstream;
  record `DMA_RUNTIME_INTEGRATION_PENDING` whenever an enterprise external
  MLflow target requires runtime OAuth M2M token acquisition.

## Cleanup procedure

1. Stop and remove only task-owned Compose projects (`docker compose -p <owned> down --volumes --remove-orphans`) and disposable test containers/networks.
2. Remove disposable temporary directories containing synthetic keys or certs.
3. Preserve all qualification reports, JUnit XMLs, and SHA-256 digests outside disposable runtime directories.
