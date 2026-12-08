# EBM public HTTP acceptance

The opt-in C2 runner follows one synthetic EBM resource chain over real HTTP, from File Batch acquisition through Prediction Gateway. Its fixture reuses the accepted CPU engineering inputs and policy. The accepted architecture and production role definitions remain the source of truth. [Architecture](architecture.md) · [Runtime compatibility](ml-runtime-compatibility.md)

The existing EBM engineering lifecycle uses real workers, HTTP and MLflow for selected steps, with internal ingestion and dataset preparation. Component/ASGI tests exercise smaller boundaries. C2 submits acquisition, dataset build and training through public endpoints, evaluates the output and deploys the same approved binding. Browser and enterprise environments have independent gates. [Engineering E2E](../tests/ml/ebm/test_realdata_e2e.py) · [C1 browser runner](frontend/browser-integration-spike.md) · [Backend acceptance](ml-runbook.md#完整-compose-回歸)

## Run on a disposable host

Use a clean checkout, Linux Python 3.12, the repository CPU Torch 2.6.0 environment, approved Docker Engine and Compose with `!override` support, sufficient Docker build/storage capacity and access to the existing image/package registries. Run as a non-root user with an isolated local Docker daemon. Keep the evidence parent outside Git and on a filesystem the daemon can bind-mount. The runner generates fresh private credentials and binds host endpoints only on loopback. For resource planning, the existing Dataset Build Worker allows 2 GiB RAM, and full builds include the CPU training layer, MLflow and MinIO. [Existing worker](../compose.ml.dataset-build.yaml) · [C2 overlay](../scripts/fixtures/ebm-public-api.compose.yaml)

```bash
umask 077
mkdir -p /path/to/private-c2-evidence
python -m pip install torch==2.6.0 --index-url https://download.pytorch.org/whl/cpu
python -m pip install -e '.[dev,training,ebm,observability]'

python -m scripts.run_ebm_public_api_e2e \
  --check-config --report /path/to/private-c2-evidence/compose-render.json

python -m scripts.run_ebm_public_api_e2e \
  --report /path/to/private-c2-evidence/c2-run.json \
  --management-port 18010 --gateway-port 18011 --mlflow-port 5000
```

Reserve loopback port 5000 for the bundled MLflow HTTP API Host allowlist. If port 5000 is occupied, use a separate disposable host or wait until it is free. Supply an unused report path per command. The rendering mode starts no runtime and reports `NOT_RUN`. Full execution accepts only a clean source checkout, builds the existing images and uses a randomized project, private env and storage tree. PostgreSQL initialization and migration enroll the dedicated actor-view login for the dataset worker. The runner starts PostgreSQL, RabbitMQ, Redis, MinIO, MLflow, migration, Management, ingestion and build workers, Relay, Supervisor, Control and Gateway. The runner uses bounded readiness and job polling. Deployment and approval run once per intended request, with a readback after transport ambiguity and no automatic replay. [Runner](../scripts/run_ebm_public_api_e2e.py) · [Worker wiring](ml-runbook.md#worker-recovery-and-rollout)

The runner generates ten Lots with 280 canonical FDC traces and 20 wafer targets, fixes the split seed to 17, and pins each JSONL file's SHA-256 in its File Batch source definition. The existing operator command enrolls sources in a read-only inbox; public ingestion creates every snapshot. The producer owns both raw snapshots and their build. Builder `ebm-dataset-builder@1.0.0` returns an immutable receipt and features `[N,7,4,9,31]`; approved recipe `ebm_poc_replay_v1@1.0.0`, architecture `ebm_cnn_v1` and `cpu-ebm-v1` consume that dataset. Native builder 2.0.0 remains covered independently by the existing native conversion, receipt, HTTP submission and train/serve cases. [Canonical fixture](../scripts/fixtures/ebm_public_api.py) · [Native regressions](../tests/ml/dataset_builder/test_native.py)

Separate synthetic producer, reviewer, deployer, and prediction-only Identity sessions exercise the real authorization path. A second tenant tests isolation. The policy comes from the current Acceptance overlay unchanged. Only an actual `APPROVED_BY_POLICY` result permits the synthetic reviewer to submit an approval for `dev`. The technical review JSON and temporary token are used through the existing operator CLI in Control. The token is private, short-lived and removed after use. Published resource identities, MLflow run/version, metrics, immutable bundle, deployment generation and prediction provenance are compared across reads. The EBM Gateway consumes precomputed spectrograms from its actual published example. [Prediction contract](prediction-contract.md) · [Source operations](data-ingress-implementation.md)

## Evidence and stop conditions

| Scenarios | Evidence |
| --- | --- |
| S01–S05 | Real dependency/HTTP readiness, allowed source discovery, authorized File Batch publication, public build worker completion, canonical receipt bytes and disjoint Lot splits on disk. |
| S06–S10 | Real training admission, attempt/spec/metric lineage, exact run/version and read-only artifact verification, exact held-out evaluation/report, isolated reviewer approval and operator publication with contract digest. |
| S11–S14 | Real controller activation, generation and route revision, prediction-only complete endpoint discovery, actual HTTP prediction and matching request/manifest/spec identity, final route readback. |
| S15 | Same-key replay and changed-input conflicts for ingestion/build/training. Fast harness tests exercise approval/deployment ambiguous-history readback without replay. |
| S16–S19 | Manifest mismatch; unauthorized approval and missing deployment approval; foreign tenant catalog/detail/predict denial; invalid dimensions/order and 413 at Gateway. |
| S20 | Sanitized outcome and exact project cleanup. Evidence file is separate from temporary credentials. |

The suite complements the existing source-disable and unauthorized/unpublished snapshot tests, policy rejection and exact-bundle tests, and serving route fencing tests. These retain their original component or real-runtime scope. [Ingestion](../tests/ml/ingestion/test_api.py) · [Build](../tests/ml/dataset_builder/test_build_jobs.py) · [Evaluation](../tests/ml/ebm/test_platform_e2e.py) · [Route fencing](../tests/ml/test_serving_runtime.py) · [Harness contracts](../tests/ml/ebm/test_public_api_runner.py)

Read the report's scenario IDs, status, last state, image IDs, operation exits, and resource/digest chain. All 20 must pass for C2. Exit 0 from rendering only proves Compose configuration. A full failed check exits 1, a missing prerequisite exits 2. Actual runtime OpenAPI digests describe the HTTP documents observed here. Formal release provenance continues to use the WP-0 OpenAPI exporter. MLflow tracking is inspected read-only. No published artifacts are modified.

S07 passes after training, binding discovery, MLflow verification and bundle verification all finish. On failure its `stage` identifies the interrupted check, and the report retains earlier observations. S09 obtains the authoritative binding digest from Management's filtered governance discovery and checks it against both approval responses. The S15–S19 references identify complementary regression coverage. Record any independent pytest execution separately from the runtime scenario results.

Default cleanup removes only the randomized project and its own private work directory. Build images and cache follow the disposable daemon's normal lifecycle. If cleanup fails, the private work directory adjacent to the report is retained. After confirming the exact recorded project and the single matching `.ml-c2-…` directory, run this recovery command from the **same checkout**, supplying the corresponding original ports. Preserve private permission on the env file.

```bash
C2_RUNTIME_DIR="$WORK/runtime" ML_INGESTION_INPUT_DIR="$WORK/inbox" \
C2_MANAGEMENT_PORT=18010 C2_GATEWAY_PORT=18011 C2_MLFLOW_PORT=5000 \
docker compose --project-directory "$PWD" --project-name "$PROJECT" \
  --env-file "$WORK/.env.ml" --profile ingestion --profile dataset-build \
  -f compose.ml.yaml -f compose.ml.ingestion.yaml -f compose.ml.dataset-build.yaml \
  -f scripts/fixtures/ebm-public-api.compose.yaml down --volumes --remove-orphans
```

Agent B and C3 can reproduce the synthetic resources from the same candidate and command. The report carries resource identities and digests; default cleanup means those IDs do not refer to a retained accessible stack. Re-run in a new owned environment and use the real Gateway endpoint's top-level validated request example. No enterprise data, C1 M1 browser result, verified release artifact or C4 deployment is implied.
