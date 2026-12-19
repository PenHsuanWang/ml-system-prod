# DMA-PR03-FIX01 deployment preflight and acceptance traceability

## Candidate and scope

| Item | Value |
| --- | --- |
| Master baseline | `5497220c5e1521179700f941de2e5b1ba12d2c04` |
| Reviewed feature baseline | `6573eceff32d815f67bae116c95b2fa9ba9e6922` |
| Executable candidate | `4adce8289a52806de8c5fd0bdda99b63f3966280` |
| Executable tree | `1ef11137cd7191e0236780e6888bd96ea796e788` |
| Feature ref | `feature/mlflow-dynamic-auth-deployment` |
| Site qualification | `SITE_QUALIFICATION_PENDING` |
| Release | `RELEASE_NO_GO` |

## Reproduction and correction

The focused baseline used the feature baseline executable with synthetic tests.
It returned exit 1 with 142 passed and seven failed in 0.50s. Six tests showed
preflight accepting a configuration that runtime rejected. The fixtures
covered a reader-only publisher with a static writer credential, a missing SQL
field, an overprivileged publisher field, and unsupported, missing or unreadable
role JSON on a separate service. The seventh test showed preflight accepting
a declared UID that differed from the enrollment account and file owner.
The existing missing-mount rejection passed.

The correction makes enrolled dynamic preflight validate every selected role
through the same required-field, allowed-field, authentication and private
connection checks used by the runtime entrypoint. The initializer uses that
contract before writing a role file. Scope-specific host and container mount
checks retain their own evidence boundaries. The corrected tests cover
complete dynamic profiles and both directions of mixed enrollment.

The legacy offline metadata check remains available and explicitly reports
`private_configuration_verified: false`. An enrolled dynamic model
fails if a selected private role file is unavailable or invalid. Successful
private verification covers the selected role JSON and the referenced dynamic
credential material. It leaves connectivity and production acceptance
unqualified.

Dynamic preflight checks the Compose UID and GID against the non-root
enrollment account. The runtime and preflight readers require owner-only
private files and reject a wrong UID. The tests cover wrong service UID/GID
and foreign ownership of role JSON, the credential directory and the
client-secret file. Numeric identities are compared under the enrollment
host's ownership view. Actual access in a container with rootless or
user-namespace mappings needs a running-container witness.
[Ownership contract](docs/deployment/dynamic-mlflow-authentication.md#bounded-dependency-qualification)

## Docker capacity and pending execution

`df -P /workspace /dev/shm` reported zero available blocks on the
workspace overlay. `docker info` reported the VFS driver, while
`df -P` on the daemon's data root returned permission denied.
`docker system df` provided inventory, and Compose v2.40.3 was
available. Capacity for a new VFS container was unverified on a host that
previously recorded `ENOSPC` during layer creation. The capacity
check was read-only. Actual candidate Compose and credential mount-rotation
witnesses are BLOCKED and carry forward to DMA-PR04. The rendered-model
result covers configuration only.

## Candidate-bound verification

The full controls ran with disposable loopback services and private
RAM-backed scratch storage. The unchanged timeout budgets, test selection
and host temporary-directory adaptation are described in the prior report.
Both full contract commands used `python -m pytest tests/ml tests/test_boundaries.py -q -rs --junitxml="$EVIDENCE_DIR/PROFILE.xml"`.
PostgreSQL used the disposable Identity SQL URLs with
`ML_REQUIRE_SERVING_RECOVERY=1`. SQLite used the default database
profile. The controlled MLflow run used a separate disposable server and
`ML_REQUIRE_TRACKING_RECOVERY=1`.

| Suite | Command or evidence | Result |
| --- | --- | --- |
| Baseline witness | `python -m pytest tests/ml/test_deployment_qualification.py tests/ml/test_deployment_entrypoint.py -q -rs -p no:cacheprovider` | Witnessed seven discrepancies on the baseline, 142 passed, exit 1 |
| Corrected focus | `python -m pytest tests/ml/init_setup tests/ml/ingestion/test_ingestion_deployment.py tests/ml/test_deployment_entrypoint.py tests/ml/test_deployment_qualification.py tests/ml/test_mlflow_runtime_config.py tests/ml/test_mlflow_auth.py tests/ml/test_mlflow_recovery.py tests/ml/test_serving_runtime.py tests/ml/test_local_serving_recovery.py -q -rs` | PASS. 606 passed, 0 failures, 0 errors, 2 skipped in 49.10s. Exit 0. |
| Controlled MLflow and recovery | `ML_REQUIRE_TRACKING_RECOVERY=1 python -m pytest tests/ml/test_mlflow_recovery.py tests/ml/test_mlflow_network_contract.py tests/ml/test_experiment_tracking.py -q -rs` | PASS. 97 passed, 0 failures, 0 errors, 0 skipped in 239.63s. Exit 0. |
| SQLite full contracts | SQLite profile above | PASS. 2,895 passed, 0 failures, 0 errors, 40 skipped in 504.60s. Exit 0. |
| PostgreSQL full contracts | PostgreSQL profile above | PASS. 2,912 passed, 0 failures, 0 errors, 23 skipped in 543.46s. Exit 0. |
| Architecture and OpenAPI | `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py tests/test_boundaries.py -q -rs` | PASS. 197 passed, 0 failures, 0 errors, 0 skipped in 6.83s. Exit 0. |
| OpenAPI HTTP byte comparison | Exported both factory contracts on the feature baseline and executable candidate, then ran `cmp` | PASS. Both comparisons exited 0. |
| Static Kubernetes and MQR | `python -m pytest tests/ml/test_qualification_provenance.py tests/ml/test_acceptance_failures.py tests/ml/k8s tests/k8s -q -rs` | PASS. 371 passed, 0 failures, 0 errors, 1 skipped in 92.40s. Exit 0. |
| Compose model | `python -m scripts.verify_init_compose` | PASS. Twelve rendered profiles and nine literal dotenv checks. Exit 0. |
| Static deployment and initialization | `python scripts/check_deployment.py`, `python scripts/check_init.py`, `python scripts/check_boundaries.py`, `python scripts/check_ingestion.py`, changed-file Ruff, and `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | PASS. All checks exited 0. |
| Documentation and manifest | `python scripts/check_docs.py`, `python scripts/update_manifest.py --check`, `git diff --check` | PASS. Documentation, manifest and whitespace checks exited 0. |
| Actual Compose and mount rotation | Read-only capacity checks above | BLOCKED |
| External provider and SITE qualification | Separate operator-managed qualification | NOT_RUN |

- FOCUS skip reasons
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 1 × Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
- GOVERNANCE skip reasons
  - 1 × requires an explicitly enrolled disposable admission test API server
- SQLITE skip reasons
  - 1 × DIE_LIVE_DATABRICKS_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
  - 1 × DIE_S3_LIVE_CONFIG is not enrolled
  - 15 × Dedicated disposable PostgreSQL test environment not enrolled
  - 1 × Disposable RabbitMQ, Redis and MLflow are required
  - 1 × Requires approved Databricks fixture, OAuth secret files and PostgreSQL
  - 1 × Requires disposable HTTP MLflow
  - 1 × Requires the disposable backend stack
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
  - 12 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 2 × Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
  - 1 × Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
- POSTGRES skip reasons
  - 1 × DIE_LIVE_DATABRICKS_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
  - 1 × DIE_S3_LIVE_CONFIG is not enrolled
  - 1 × Disposable RabbitMQ, Redis and MLflow are required
  - 1 × Requires approved Databricks fixture, OAuth secret files and PostgreSQL
  - 1 × Requires disposable HTTP MLflow
  - 1 × Requires the disposable backend stack
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
  - 12 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 1 × Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL

Both full contract fixtures released all six owned service ports.

Original JUnit receipt SHA-256 digests

- FOCUS `3ecffcc188c7f080c51fdc32c73057270bb17eaade7d4e6d4768feb2377b15bd`
- API `a2a587b2eea5b831164ddd58a9a0152533b1af3f5481d5db72c542c1a1bd6e67`
- GOVERNANCE `9109a4bb28da7ea7ba61325612a5cfa0ae932386bf4e51fa82d087e22410224b`
- TRACKING `810210ccbfe0ed1b7ce6294ae8d6d098f020ff0035fb0a075379a4a3c1e254a3`
- SQLITE `c5c428e71c7fbd1f6a7afe02d89975a9a77356b9e69043c2c39329a4d280f964`
- POSTGRES `978959bf337de6226fca7731db3b6da0572a3720d57547aa3078b51ab2ad54ec`

## Final acceptance traceability closure

Independent source review accepted the shared private-role validation (F01)
and runtime ownership correction (F02). The authoritative individual AC01–AC48
requirements were then recovered from the original DMA-PR03 engineering plan
and supplied for F03. The restored matrix transcribes those requirements and
records the implementation, exact evidence, verification level, candidate,
assessment and remaining conditions for each item. The earlier report remains
a historical engineering crosswalk. [Authoritative matrix](docs/deployment/dma-pr03-acceptance-traceability.md)
[Historical crosswalk](DMA_PR03_DYNAMIC_MLFLOW_DEPLOYMENT_DELIVERY_REPORT.md#historical-engineering-crosswalk)

The restored assessments are **46 PASS, 0 FAIL, 2 BLOCKED and 0 NOT_RUN**.
The two blocked items are AC16, Existing-volume upgrade preservation, and
AC40, Controlled actual runtime evidence. AC16 has controlled file and
configuration preservation checks, with candidate upgrade execution on an
existing volume still pending. AC40 has passed loopback MLflow, SDK and TLS
evidence, with the actual candidate Dynamic Compose witness still BLOCKED.
AC24 passes for the explicit secret rotation contract and local replacement
assertions. Actual client-secret mount replacement and rotation remain
independently BLOCKED.

For AC37, the supplemental check ran from executable candidate
`4adce8289a52806de8c5fd0bdda99b63f3966280`. It used
`scripts.qualify_provider_compose_runtime._init_project_skeleton`,
`_build_provider_inputs_for_actors` and `_catalog_only_profile` to generate
synthetic inputs, then ran the resulting `docker compose ... config --format json`
command. The model had provider discovery enabled and ingestion disabled.
Assertions confirmed that Management had no MLflow credential environment
keys, secret declarations or credential mounts, and the profile selected no
MLflow authentication overlay. The render exited 0. Evidence level is
`RENDERED_CONFIGURATION`. Actual catalog-only container execution and
deployment-specific UID mapping continue under their runtime gates.

The closure started from reviewed HEAD
`1c1046a39b5f8529eac9ac76fae368f45000afa8`. The prior test results and
candidate identities in this report remain bound to their tested executable.
The delivery diff contains the acceptance matrix, this report, the historical
crosswalk pointer and the regenerated file manifest. An exact Git comparison
against the reviewed HEAD permits only these documentation and manifest paths.
The final executable paths match `4adce8289a52806de8c5fd0bdda99b63f3966280`.
Documentation, canonical manifest and whitespace checks apply to the delivery
commit.

`SITE_QUALIFICATION_PENDING` and `RELEASE_NO_GO` remain in effect.
