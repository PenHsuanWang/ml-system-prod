# DMA-PR03-FIX02 secret mount authorization and rotation lifecycle

## Candidate and disposition

| Item | Value |
| --- | --- |
| Master baseline | `5497220c5e1521179700f941de2e5b1ba12d2c04` |
| Reviewed feature baseline | `ad903517b7f1a9f6a2f5024eb28e45a1ae283a83` |
| Tested executable | `36aa94d19f756a65245fdb5561f3dc72fd4b8902` |
| Tested executable tree | `dd43b3a173f0a992bc6474827f4c59be92f07231` |
| Feature ref | `feature/mlflow-dynamic-auth-deployment` |
| Site qualification | `SITE_QUALIFICATION_PENDING` |
| Release | `RELEASE_NO_GO` |

F04 is corrected at offline deployment preflight. F05 is addressed by the
rotation and rollback procedure, source review and rendered Compose topology.
Execution of rotation, rollback and service reattachment remains a DMA-PR04
container witness. The complete AC01–AC48 wording is retained. AC16 and AC40
remain BLOCKED, and the actual client-secret rotation witness is independently
BLOCKED. [Authoritative acceptance trace](docs/deployment/dma-pr03-acceptance-traceability.md)

## F04 baseline and correction

On `ad903517b7f1a9f6a2f5024eb28e45a1ae283a83`, preflight found the
designated runtime JSON and tracking CA without evaluating the rest of the
file mounts as an authorization inventory. The baseline negative controls kept the
required primary mounts and used a synthetic static writer and dynamic reader.
The ten tests expecting rejection failed with `DID NOT RAISE QualificationError`.
The two controls for legitimate provider mounts passed.

| Synthetic mount in baseline model | Baseline | Corrected |
| --- | --- | --- |
| Reader-only Contract Publisher, extra writer role JSON named secret | Accepted | Rejected |
| Management, extra writer role JSON named secret | Accepted | Rejected |
| Contract Publisher, read-only bind of the writer JSON file | Accepted | Rejected |
| Management, read-only bind of the directory containing that JSON | Accepted | Rejected |
| Management, the same directory at an approved catalog bind target | Accepted | Rejected |
| Contract Publisher, separate symbolic or hard link to the writer JSON | Accepted in both cases | Rejected in both cases |
| Management, allowed provider secret name or tracking CA using the writer JSON as its source | Accepted in both cases | Rejected in both cases |
| Management, inherited Operator mounts | Accepted | Rejected |
| Management discovery and Ingestion Worker acquisition mounts assigned to their respective roles | Accepted in both profiles | Accepted in both profiles |

This evidence is from offline model checks. The cases did not start affected
containers or use private deployment data.

The preflight now inventories each selected role's binds, secrets and configs.
It checks all named file mounts against the primary role JSON, tracking CA and
the existing role-specific provider secret names and targets. It rejects
mounts inherited with `volumes_from`, mounts that shadow approved file targets,
and other mounted sources that resolve to, or encompass, declared private
role files. Existing private role files must have one link. This detects hard
links even when the other path is inside a directory bound elsewhere. Primary
role reads still use the existing shared field, authentication and ownership
validation. Legacy metadata-only preflight still checks the inventoried
topology and reports `private_configuration_verified: false` when no dynamic
private input is enrolled. Missing metadata-only host files limit file-level
evidence.

Four additional metadata-only controls cover a provider secret mounted on an
unapproved role, an unselected role file exposed by a bind, an additional
named config and a bind that shadows the primary mount. Provider positives
cover the two existing named Databricks mounts and actual initializer renders
with Oracle and S3 acquisition and Discovery mounts. Their preflight assertions
are configuration evidence. Existing source, provider and catalog-only
contracts retain their original qualification requirements.

## F05 topology and required container witness

External and Hybrid retain `gateway.network_mode: service:control`.
Gateway declares its Control dependency. The Hybrid frontend depends on
healthy Gateway and Management and uses `control:8001` as its prediction
upstream. The Compose verifier renders these profiles and checks the Hybrid
Gateway namespace reference and frontend upstream. The runbook uses the
existing Control-before-Gateway recovery sequence and starts Hybrid frontend
after the replacement Gateway is ready. It records the old ACTIVE route,
checks Gateway's new namespace reference, verifies an authenticated prediction
on the same authorized assignment and repeats these checks after rollback.
[Rotation and rollback runbook](docs/deployment/dynamic-mlflow-authentication.md#client-secret-rotation-and-rollback)

The read-only preflight used `df -h /workspace /dev/shm`, `docker info`,
`docker system df` and `docker compose version`. The workspace overlay had
0 bytes available, the daemon used VFS and Compose was v2.40.3. The daemon's
data-root capacity probe returned permission denied. A prior VFS layer
creation attempt recorded ENOSPC. No new container rehearsal was attempted in
this capacity state and no existing resources were removed.
[Prior capacity evidence](DMA_PR03_FIX01_PREFLIGHT_DELIVERY_REPORT.md#docker-capacity-and-pending-execution)

DMA-PR04 must execute the approved immutable candidate in actual Compose.
Capture runtime UID and file access, replacement of the mounted secret,
Control/Gateway attachment, preservation and recovery of ACTIVE routed
prediction, Hybrid frontend readiness where deployed, and rollback using a
still-valid prior credential. Existing-volume upgrade remains a separate
container witness. Keep deployment-specific ownership mappings and external
issuer qualification open.
[Pending container witness](docs/deployment/dynamic-mlflow-authentication.md#pending-dma-pr04-container-witness)

## Candidate-bound verification

The baseline negative controls used the reviewed feature baseline executable
with the new synthetic witness tests. All corrected suites ran in a detached
checkout of the executable candidate above. Local runtime fixtures used Python
3.12.14, PostgreSQL 17.12, Redis 8.0.2 and RabbitMQ 4.0.5. SQLite used the
default test persistence profile. PostgreSQL used independent test identity
connections and `ML_REQUIRE_SERVING_RECOVERY=1`. The controlled MLflow
recovery, TLS and proxy tests used an owned loopback MLflow server with
`ML_REQUIRE_TRACKING_RECOVERY=1`. Scratch storage and retained raw receipts
were private. No external site was contacted.

| Suite | Command | Result |
| --- | --- | --- |
| Baseline mount controls | `python -m pytest tests/ml/test_deployment_qualification.py -q -rs -p no:cacheprovider -k 'unapproved_private_role_exposure or role_scoped_provider_mounts' --junitxml="$EVIDENCE_DIR/baseline.xml"` | 2 passed, 10 failed, 0 errors and 0 skipped in 0.20s. Exit 1. The 10 failures reproduced F04. |
| Corrected mount controls | `python -m pytest tests/ml/test_deployment_qualification.py -q -rs -p no:cacheprovider -k 'unapproved_private_role_exposure or role_scoped_provider_mounts or complete_file_mount_inventory' --junitxml="$EVIDENCE_DIR/mount-matrix.xml"` | PASS. 16 passed, 0 failed, 0 errors, 0 skipped in 0.65s. Exit 0. |
| Deployment, initialization, authentication, and Serving | `python -m pytest tests/ml/init_setup tests/ml/ingestion/test_ingestion_deployment.py tests/ml/test_deployment_entrypoint.py tests/ml/test_deployment_qualification.py tests/ml/test_mlflow_runtime_config.py tests/ml/test_mlflow_auth.py tests/ml/test_mlflow_recovery.py tests/ml/test_serving_runtime.py tests/ml/test_local_serving_recovery.py -q -rs --junitxml="$EVIDENCE_DIR/focus.xml"` | PASS. 622 passed, 0 failed, 0 errors, 2 skipped in 76.86s. Exit 0. |
| Controlled MLflow and TLS | `ML_REQUIRE_TRACKING_RECOVERY=1 python -m pytest tests/ml/test_mlflow_recovery.py tests/ml/test_mlflow_network_contract.py tests/ml/test_experiment_tracking.py -q -rs --junitxml="$EVIDENCE_DIR/tracking-http.xml"` | PASS. 97 passed, 0 failed, 0 errors, 0 skipped in 305.40s. Exit 0. |
| Full SQLite contracts | `python -m pytest tests/ml tests/test_boundaries.py -q -rs --junitxml="$EVIDENCE_DIR/sqlite.xml"` | PASS. 2,911 passed, 0 failed, 0 errors, 40 skipped in 569.43s. Exit 0. |
| Full PostgreSQL contracts | `ML_REQUIRE_SERVING_RECOVERY=1 python -m pytest tests/ml tests/test_boundaries.py -q -rs --junitxml="$EVIDENCE_DIR/postgres.xml"` | PASS. 2,928 passed, 0 failed, 0 errors, 23 skipped in 609.06s. Exit 0. |
| OpenAPI and architecture | `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py tests/test_boundaries.py -q -rs --junitxml="$EVIDENCE_DIR/api.xml" --basetemp "$SCRATCH_DIR/candidate"` | PASS. 197 passed, 0 failed, 0 errors, 0 skipped in 6.83s. Exit 0. |
| OpenAPI HTTP byte comparison | `python -m pytest tests/ml/test_openapi_export.py -k live_network_http_export -q --basetemp "$SCRATCH_DIR/baseline"` on `ad90351`, then `cmp` on candidate and baseline `management.openapi.json` and `prediction.openapi.json` | PASS. Baseline export and both byte comparisons exited 0. |
| Kubernetes offline and MQR gate contracts | `python -m pytest tests/ml/test_qualification_provenance.py tests/ml/test_acceptance_failures.py tests/ml/k8s tests/k8s -q -rs --junitxml="$EVIDENCE_DIR/governance.xml"` | PASS. 371 passed, 0 failed, 0 errors, 1 skipped in 111.54s. Exit 0. |
| Rendered Compose profiles | `python -m scripts.verify_init_compose` | PASS. 12 rendered profiles and nine literal dotenv checks. Exit 0. |
| Architecture, initialization, deployment and ingestion checks | `python scripts/check_boundaries.py`, `python scripts/check_init.py`, `python scripts/check_deployment.py`, `python scripts/check_ingestion.py` | PASS. All four checks exited 0, including strict deployment typing. |
| Lint | `python -m ruff check bootstrap/deployment_cli.py tests/ml/test_deployment_qualification.py tests/ml/init_setup/test_provider_compose_deployment.py`, `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | PASS. Both checks exited 0. |
| Documentation and canonical manifest | `python scripts/check_docs.py`, `python scripts/update_manifest.py --check`, `git diff --check` | Checked on the final documentation tree. |
| Container rotation, rollback and existing-volume upgrade | Read-only capacity check recorded above | BLOCKED |
| External deployment and SITE qualification | Existing separate qualification gates | NOT_RUN |

The focused, API and contract pytest runs used `PYTEST_ADDOPTS="-p no:cacheprovider"`.
The intermediate unpublished executable `c85acfb` failed the strict deployment
typing check on two mount-entry assignments. The final candidate adds local type
annotations. All results in the corrected ledger are from the final executable.

- FOCUS skip reasons
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 1 × Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
- SQLITE skip reasons
  - 1 × DIE_LIVE_DATABRICKS_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
  - 12 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 1 × Requires the disposable backend stack
  - 1 × DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
  - 1 × DIE_S3_LIVE_CONFIG is not enrolled
  - 1 × Requires approved Databricks fixture, OAuth secret files and PostgreSQL
  - 1 × Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
  - 1 × Disposable RabbitMQ, Redis and MLflow are required
  - 15 × Dedicated disposable PostgreSQL test environment not enrolled
  - 2 × Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
  - 1 × Requires disposable HTTP MLflow
- POSTGRES skip reasons
  - 1 × DIE_LIVE_DATABRICKS_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
  - 12 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 1 × Requires the disposable backend stack
  - 1 × DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
  - 1 × DIE_S3_LIVE_CONFIG is not enrolled
  - 1 × Requires approved Databricks fixture, OAuth secret files and PostgreSQL
  - 1 × Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
  - 1 × Disposable RabbitMQ, Redis and MLflow are required
  - 1 × Requires disposable HTTP MLflow
- GOVERNANCE skip reasons
  - 1 × requires an explicitly enrolled disposable admission test API server

Both full contract fixtures released all six owned service ports.

### JUnit receipt digests

- BASELINE `95ba48b222931639455624eabf26d9b56d9715cfaa0bdab4ece7d957cb0b1475`
- MOUNT `e504f5a5f8c298272bcec63b84c00b113f6ff850112e69d13c6d23c1a8ae3c8b`
- FOCUS `32ace8fa6f42242f2cd808cb8632159d7adc6b6e4b74540dc11acbec71f8a9b1`
- TRACKING `fbe8d8d049a837b4dc4638f092386d9f959387187d970ba1e2409760ee64ef4b`
- SQLITE `c1b38f55907c90d8b25c4e9b5cdeb2c4df8d76ac2bb3df47251ff56cd92d57db`
- POSTGRES `386a03b1a14da342569d5c40e4c9b2e55d12c6a4357ee033fe8c9a144afdd6b8`
- API `a053300f5f96961d8d2fce53f0268d793f19f04979435bf3a41a146d43b538e1`
- GOVERNANCE `e977a448e9a9f1d1ff854c45359317fd2b1d566794a5efb496427eb548481466`

## Git delivery and protected boundaries

The executable commit changes `bootstrap/deployment_cli.py`,
`tests/ml/test_deployment_qualification.py` and
`tests/ml/init_setup/test_provider_compose_deployment.py`. The delivery
documentation updates this report, the authoritative acceptance trace, the
MLflow rotation runbook, the Hybrid quickstart and the canonical file manifest.
The documentation commit has the tested executable as its parent. The
delivery diff against that parent contains only those documentation and
manifest paths.

Runtime entrypoints, credential providers, acquisition, Serving and
deployment models are unchanged. The feature diff leaves Docker Compose and
Kubernetes models, API implementation, dependencies and qualification
workflows byte-identical to the reviewed baseline. Retained test evidence for
unchanged historical criteria remains bound to the candidate named in each
matrix row. The prior qualification gates retain their original authority.
