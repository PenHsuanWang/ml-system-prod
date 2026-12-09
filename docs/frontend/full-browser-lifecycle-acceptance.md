# C3 integrated browser lifecycle acceptance

C3 runs the shipped SPA in Chromium through the read-only Nginx container. Management and Prediction Gateway use their separate same-origin proxies. The test generates one EBM resource chain in a disposable Compose project. It uses PostgreSQL for both ML state and scoped Identity, RabbitMQ, Redis, MinIO, MLflow, ingestion and dataset workers, the training supervisor, Control and Serving.

The existing A4 mounted suite checks the browser application's behavior with controlled responses. C1 exercises the Compose browser foundation. C2 exercises the public HTTP lifecycle directly. C3 drives lifecycle mutations through the rendered application and adds independent HTTP and artifact readback. Each result has its own scope.

## Prepare the host

Use the [integrated UX qualification guide](integrated-ux-qualification.md) to enroll the candidate and keep engineering, synthetic browser, and native runtime evidence separate.

Use a clean Linux checkout at the candidate SHA, as an unprivileged user. Use an authorized local Docker daemon with Compose support for `!reset` and `!override`, Node.js 22.12 or newer, the repository Python environment with MLflow, and Chromium. Reserve loopback ports for Web and MLflow. Use port 5000 for the bundled tracker because its HTTP API has an explicit Host allowlist. Inspect host and Docker CPU, memory, swap, free storage and other workloads. Each full run uses one Playwright worker and trains the two models sequentially.

Install the frontend dependencies using the committed lockfile and install Chromium if the host has no approved executable.

```sh
cd frontend
npm ci --no-audit --no-fund
npx playwright install chromium
cd ..
umask 077
evidence_dir="$(mktemp -d /tmp/ebm-acceptance.XXXXXXXX)"
```

Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` if using an installed host Chromium. Keep the evidence directory private and outside the checkout. Commands create new report files exclusively. Use a fresh output name for each attempt.

## C1 and C2 prerequisites

Execute sequentially. Retain the exact candidate revision and runtime result for each.

```sh
python scripts/run_frontend_compose_e2e.py \
  --port 18080 --report-json "$evidence_dir/c1-report.json"
python -m scripts.run_ebm_public_api_e2e \
  --check-config --report "$evidence_dir/c2-config.json"
python -m scripts.run_ebm_public_api_e2e \
  --report "$evidence_dir/c2-report.json" \
  --management-port 18010 --gateway-port 18011 --mlflow-port 5000
```

A C2 configuration result leaves runtime scenarios at `NOT_RUN`. A C2 runtime prerequisite needs all S01–S20 on the candidate.

## Run C3

```sh
python -m scripts.run_ebm_full_browser_e2e \
  --check-config --report "$evidence_dir/c3-config.json"
python -m scripts.run_ebm_full_browser_e2e \
  --port 18080 --mlflow-port 5000 --report "$evidence_dir/c3-run.json"
```

For repeatability, run the same command again with a fresh report path (after loopback port `5000` TCP `TIME-WAIT` clears between consecutive C2/C3 runs) and compare the independently allocated resource identities. The runner creates a unique Compose project, env file, readonly source inbox mount and shared runtime. The rendered model check pins both published loopback ports, writable dataset and execution mounts, the dataset worker's read-only snapshot mount, Nginx upstreams and runtime OpenAPI prefixes. C3 uses the standard frontend overlay and a test-only one-hour Identity lifetime for its bounded multi-role session.

For Reference storage-mount qualification, `--empty-catalog` adds the supported Catalog overlay with zero connections or grants. This fixture qualifies the Catalog-enabled deployment with no Warehouse queries. The default run qualifies the Catalog-disabled deployment. Both builds use their own exported runtime contracts. The File Batch lifecycle and its acceptance assertions are the same.

`--check-config` renders without starting containers. A valid configuration exits 0 with runtime `NOT_RUN`. A full run exits 0 only after the browser case, independent verification, negative probes and cleanup. Exit 1 records a failed execution and exit 2 records a blocked prerequisite. The browser case has a 32-minute deadline and no automatic retry. It uses the application's bounded observation controls. Before the first training admission, the runner stops only the owned Compose project's Supervisor for a bounded interval. The browser must read the admitted job in a nonterminal state, stop observation, explicitly resume and reread that same job before the runner restarts the Supervisor. The case then requires the same job to complete and checks the browser write sequence for any cancellation. On failure or interruption the runner attempts to restart the Supervisor before scoped project cleanup.

The test profile is intentionally isolated.

```sh
cd frontend
PLAYWRIGHT_E2E_PROFILE=full-lifecycle-mvp npm run test:e2e -- --list
```

Listing only verifies selection. Execution requires the runner's private `C3_BROWSER_FIXTURE` enrollment. It fails before launching Chromium when enrollment is missing. Existing `all` selects M1 plus EBM Portal. Traces, screenshots and videos are disabled by default.

## Fixture ownership and scenario sequence

The runner reuses the C2 ten-Lot synthetic fixture, with 280 FDC traces and 20 wafer targets. It enrolls the approved File Batch versions and uses the dataset worker's dedicated SQL actor-view login. A producer with ingestion, dataset, training and model-read permissions creates both snapshots and builds `ebm-dataset-builder@1.0.0` with the fixture split seed. The dataset uses per-sample shape `[7,4,9,31]`. Independent artifact verification confirms the leading sample dimension, receipt bytes and distinct train, validation and test Lot splits.

The producer configures `ebm_poc_replay_v1@1.0.0` and selects `cpu-ebm-v1`. The browser verifies and explicitly accepts the exact Dataset, configures the same C2 model parameters and compares the reviewed request to the actual admission POST. A separate reviewer reads the binding, lineage and actual recorded evaluation. A private file rendezvous requests independent read-only verification of the exact dataset, admitted job, MLflow model version, immutable model bundle and evaluation report digest before browser approval. The browser stops at the actual policy decision unless it is `APPROVED_BY_POLICY`. [Training wizard](training-experiment-experience.md)

The reviewer explicitly approves for `dev`. The runner independently reads the approval and uses the C2 operator command for technical Prediction Contract publication on that exact binding. This is the only mid-lifecycle operator write. It uses a separate rendezvous and records the contract digest, usage revision and binding identity. The runner prepares sources and principals only before the browser starts. It does not seed published snapshots, a dataset, a model, an approval or a deployment.

The deployment operator holds model-read and deployment permissions. The operator verifies the exact governance handoff, continues to endpoint inspection, then explicitly confirms the reviewed rollout. [Model Delivery walkthrough](model-delivery-experience.md#review-and-observe-a-rollout) The prediction-only principal independently discovers the assigned endpoint and uses the published EBM spectrogram example through the Prediction Playground. The test compares actual response provenance to the browser's SQL route readback and Gateway discovery. It verifies finite EBM outputs within the published contract.

A second training and approval produces a distinct registered version of the same model. A reviewed replacement, retirement/release check and historical rollback create two more generations. The same endpoint receives a real prediction on each active generation. Independent readback verifies exact assignments, creation audits and unchanged fixed identities after retirement.

The browser also tests invalid snapshot evidence, invalid prediction input, Stop and Resume without backend cancellation, explicit write counts, and logout. Separately labeled direct HTTP probes test the predictor's Management denial, cross-tenant endpoint visibility, role-specific write denial, missing snapshot visibility, a mismatched manifest on the same real snapshots, foreign prediction denial, invalid tensor and pad order, and Nginx's oversized prediction request boundary.

## Evidence and cleanup

The private JSON report contains stage status, exact Git revision, fixture and profile, effective Compose checks, runtime image IDs, contract provenance and digests, resource limits, sampled memory peaks and container exits, selected HTTP status and correlation IDs, and the allowlisted immutable resource chain. It separates browser responses, independent public API readback, read-only artifact verification and operator publication. Sampled peaks describe observed measurements. An offline integrity check and the bundle's stated provenance remain separate from verified release provenance.

The failure report includes the attempted scenario, sanitized error code, and completed browser checkpoints. Failed dependent stages leave unattempted cases at `NOT_RUN`. Service states, available OOM flags, recognized storage exhaustion and any diagnostic or cleanup failures are recorded separately. C1, C2, profile listings, documentation checks and repeatability are separate evidence. Browser acknowledgement, persisted lifecycle state, SQL assignment, Gateway discovery and actual inference have separate evidence. A successful inference establishes the provenance of that request.

On failure or interrupt the runner closes its owned browser process and stops only the uniquely named Compose project. It verifies that project-labeled containers, networks and volumes are gone before removing its private runtime. If cleanup fails, keep the mounted files and run the argument array in `cleanup_compose_arguments` with `down --volumes --remove-orphans` appended, on the same host and project. Retain sanitized reports only. Keep raw Playwright output, credentials and tokens out of issue trackers and Git.

## Diagnose training ownership in an isolated runtime

Add `--observe-training` to the C3 command to capture the first training attempt's SQL heartbeat, ownership transitions, execution marker and tracking phase. On failure it collects bounded, allowlisted training and MLflow failure events from the owned Supervisor, Control and compute process before cleanup. An unavailable process or a mismatched PID scope provides no proof of a physical stop.

For a narrower comparison, run the following commands from the repository root on a host that satisfies the prerequisites above. Use each enrolled checkout in turn and allocate new private reports. The observer reuses the C2 ingestion, dataset, training, binding and tracking checks. The second command stops only its own Supervisor before admission, reads the admitted job while the Supervisor is stopped and resumes the same container. These commands qualify training only. Reserve loopback port 5000 for the reference MLflow Host allowlist.

```sh
python -m scripts.qualify_ebm_training_runtime --report "$evidence_dir/training-normal.json"
python -m scripts.qualify_ebm_training_runtime \
  --hold-supervisor --report "$evidence_dir/training-restarted.json"
```

The opt-in `training-runtime-comparison` job runs both variants for the candidate and the specified master SHA. It compares separate projects using equivalent synthetic workloads and retains sanitized observations for each.

C3 checks the actual bundled MinIO data mount after building Web. The check
writes and reads a synthetic object under the disposable project's dedicated
probe prefix. A MinIO `XMinioStorageFull` rejection is recorded separately
from an MLflow HTTP error. Operators should enroll a disposable Docker host with
sufficient artifact-volume capacity for builds and runtime. On the isolated
GitHub-hosted CI job only, the workflow can release unused build cache after
this exact rejection and repeat the probe. Loaded release images, volumes and
existing artifacts remain available. Ordinary local runs report storage
exhaustion and perform scoped project cleanup.

## Enterprise handoff

C4 needs the target Kubernetes environment, actual external Databricks and MLflow, self-managed RabbitMQ, deployment-site storage and persistence, network and identity enrollment, measured resource limits, and an enterprise lifecycle with recovery evidence. The bundled File Batch fixture establishes no connectivity to those services.

See [C1 browser foundation](browser-integration-spike.md), [C2 public HTTP acceptance](../ebm-public-api-acceptance.md), and [Deployment & Requalification](deployment-requalification.md).
