# IDE-PR04-FIX01 S3 Metadata Encoding Delivery Report

## A. Executive summary

Selected master `7f9924b613f3eb0f45c27028a49abf4ebaede7bf` and the existing feature baseline `de07bc860b677553c55137d73eb881b32c4ff52b`. The remote branch contained the five requested IDE-PR04 commits and the checkout was clean. The executable candidate is `d712cba3682160fc1c4a0c4cceb73e9ec36c3ef0`.

Browse, Exact Lookup and Scoped Search use one decoder with the startup-loaded `response_key_encoding` discovery setting. F01 is resolved by refusing ambiguous identities under the default `strict_percent`. Q01 is addressed by explicit `form_urlencoded` enrollment for a verified provider convention. Literal percent escapes, plus signs, whitespace and Unicode are preserved across the three operations.

**Disposition** `IDE_PR04_FIX01_READY_FOR_REVIEW`. Controlled acceptance passed. Disposable MinIO and the full container Backend Stack remain blocked locally. `IDE_PR01_FIX02_CI_CLOSED` is preserved and `SITE_QUALIFICATION_PENDING` remains in effect.

## B. Before and after evidence

The pre-fix test ran on `de07bc860b677553c55137d73eb881b32c4ff52b` with boto3 and botocore 1.42.42, a synthetic ListObjectsV2 response over verified loopback HTTPS and the production NativeRuntime provider. The command used the four cases in the new test file at the time of reproduction and the six originally added HTTP cases.

```sh
python -m pytest tests/ml/catalog/test_s3_metadata_encoding.py \
  tests/ml/catalog/test_s3_object_verification.py::test_unsafe_object_uri_never_reaches_provider \
  -q -rs
```

It exited 1 with 8 expected failures and 2 passing cases in 2.12 s.

| Scenario | Before | Candidate expectation verified by the focused tests |
|---|---|---|
| F01-A, one space key with size 10 | Browse returned `equipment/trace+file.parquet` with size 10 for the encoded space key | Strict Browse fails closed before returning an object or cursor. Enrolled form Browse returns `equipment/trace file.parquet` with the space object's fixture metadata. |
| F01-B, distinct space and plus keys, sizes 10 and 20 | Browse returned `equipment/trace+file.parquet` twice with sizes 10 and 20 | Strict Browse refuses the page. In form mode the keys are distinct with their own metadata. Standard percent responses also preserve both identities. |
| Q01-A, form-style response to exact and search | Both operations rejected the bare plus and returned no object | Both still reject the same response under the strict default. Explicit form enrollment enables exact and search readback of the space key. |
| Malformed and duplicate HTTP fields | Six original cases returned HTTP 200 and each called the provider once. Encoded parameter aliases and duplicate keys, prefixes or search names were reduced to the last field by the framework. | HTTP 422 with `SCHEMA_MISMATCH` and zero provider calls. An additional duplicate-bucket case, malformed encoding for every operation and valid escaped identities are covered. |

The cross-operation TLS test drives the actual Management routes with an enrolled provider under each mode. It compares stable sizes, keys and ETags for space, plus, literal `%2B`, `%20`, `%2F`, `%25`, Unicode and folder markers. It verifies a virtual prefix has no object item, reads an approved root containing both space and plus, denies a distinct plus-root before network access and sends the original opaque provider token on the next Browse and Search page.

## C. Architectural change

`bootstrap/catalog_wiring.py` extracts the closed encoding enumeration from the discovery envelope and validates the remaining fields with the existing acquisition `ConnectionConfig` constructor. `bootstrap/provider_configuration.py` reuses the same parser for offline deployment import. The importer preserves the approved mode on publication. Offline native policy validation uses bound mapping readers. Managed config and secret-file verification, independent identity checks and optional SDK enablement remain part of startup.

`src/infrastructure/catalog/s3_metadata.py` carries the mode through a read-only, copied provider mapping to the spawned call. The common parser decodes keys, virtual prefixes and an echoed prefix. The signed request and worker lifecycle are still owned by the existing metadata boundary. `src/api/catalog/native.py` uses a shared S3-only URI check before domain validation and dispatch. The existing HTTP schemas, operation IDs and routes remain byte-identical in the exported contracts.

Browse now shares the existing exact/search checks for an explicit `EncodingType=url`, exact bucket or prefix echoes when present, valid delimiter and truncation. The parser rejects duplicate decoded records within Browse and Search. Exact Lookup keeps `inconclusive` for duplicate exact evidence. Object entries and CommonPrefixes remain separate collections. The acquisition config, digest and worker are outside the production diff. NativeRuntime, policy, cursor storage and the Databricks and Oracle discovery implementations were preserved.

`scripts/qualify_provider_compose_runtime.py` extends its existing disposable fixture to record raw MinIO convention and exercise all three Management routes. Only the provisioning identity seeds synthetic objects. The candidate Management image uses the resulting discovery-only enrollment for the readback.

## D. Encoding matrix

| Provider URL-encoded identity | Strict-percent result | Form-URL-encoded result |
|---|---|---|
| `trace_file` | `trace_file` | `trace_file` |
| `trace%20file` | `trace file` | `trace file` |
| `trace+file` | Reject | `trace file` |
| `trace%2Bfile` | `trace+file` | `trace+file` |
| `trace%252Ffile` | `trace%2Ffile` | `trace%2Ffile` |
| `trace%252Bfile` | `trace%2Bfile` | `trace%2Bfile` |
| `trace%2520file` | `trace%20file` | `trace%20file` |
| `trace%25file` | `trace%file` | `trace%file` |
| `trace%ZZfile`, `trace%`, `trace%2` | Reject | Reject |
| `trace%FFfile`, `%C0%AF` | Reject | Reject |
| `%00`, `%1F`, `%7F` | Reject invalid key | Reject invalid key |
| `%EF%BF%BD` | Literal U+FFFD | Literal U+FFFD |
| `%20key%20` | Both spaces retained | Both spaces retained |
| Multibyte, combining sequence, adjacent escapes | Exact scalar sequence | Exact scalar sequence |
| 512/513 two-byte characters | 1,024 bytes accepted, 1,026 rejected | 1,024 bytes accepted, 1,026 rejected |

Ingress HTTP still uses ordinary query-string decoding. Clients encode literal plus as `%2B` and literal percent as `%25`. The URI guard operates on raw bytes before relying on framework interpretation. It rejects invalid expansions and repeated identity fields that decode to the same parameter name. For example, `key=equipment%2Ftrace%25ZZ` remains a valid key containing literal `%ZZ`.

The SDK request receives the authorized literal prefix and serializes it for the verified signed GET. In pinned botocore 1.42.42, `set_list_objects_encoding_type_url` sets `encoding_type_auto_set` only if the caller omits the field. The `decode_list_object_v2` handler passes Prefix, Delimiter, StartAfter, Contents Key and CommonPrefixes Prefix to `_decode_list_object`, which decodes only when that flag is set. The application supplies `EncodingType="url"` explicitly. The TLS wire tests confirm that the listing parser receives these identities still encoded and decodes them once. Tokens and ETags are transported without applying either encoding mode.

## E. Security evidence

- The default rejects a bare plus, malformed percent escapes, invalid UTF-8, missing URL-encoding evidence and contradictory listing echoes. Tests confirm deterministic form decoding for an explicitly approved mode. An error terminates the page before publication or cursor issuance.
- Request-side scope is checked before dispatch and policy evidence is checked again afterwards. The scope compares literal decoded identities. Provider response semantics never change the requested literal prefix or the signed request guard.
- The GET authority, bucket/path style, ListObjectsV2 parameter multiset, one-attempt budget, TLS trust, redirect rejection and 256 KiB bounds remain enforced. The same cancellation/reaping tests exercise both S3 and Oracle and preserve FIX02 capacity safety.
- Continuations remain process-local, operation-bound and scoped to the tenant, actor, connection, query, limit and matching grants. TTL and maximum capacity are 300 seconds and 1,024 handles. Tests send a literal space, plus and percent-bearing provider token through the signed continuation without exposing it as a public handle.

## F. Regression ledger

Executable candidate `d712cba3682160fc1c4a0c4cceb73e9ec36c3ef0` was tested on Linux
with Python 3.12.14, the hash-pinned provider SDKs, PostgreSQL 17.12,
Redis 8.0.2 and RabbitMQ 4.0.5 from signed Debian packages. PostgreSQL
used a fresh migrated database with required serving/Identity recovery.
Frontend used Node 24.22.3, npm 11.19.1 and Chromium 156.0.8078.79.
The three Playwright profiles ran with real built assets and the existing
loopback fixtures. Pytest also wrote private JUnit reports. Shell durations
cover the command as run, and suite durations come from its test runner.

| Gate | Command | Exit | Passed | Failed | Errors | Skipped | Duration |
|---|---|---:|---:|---:|---:|---:|---:|
| focused | `python -m pytest tests/ml/catalog/{test_s3_metadata_encoding,test_native_discovery_sdk,test_native_discovery,test_s3_object_verification}.py -q -rs` | 0 | 198 | 0 | 0 | 2 | 35.27 s |
| native-runtime | `python -m pytest tests/ml/catalog/{test_native_runtime_isolation,test_oracle_table_verification,test_s3_object_verification}.py -q -rs` | 0 | 117 | 0 | 0 | 0 | 24.57 s |
| catalog | `python -m pytest tests/ml/catalog -q -rs` | 0 | 403 | 0 | 0 | 2 | 60.16 s |
| s3-acquisition | `python -m pytest tests/ml/ingestion/s3 -q -rs` | 0 | 94 | 0 | 0 | 1 | 18.00 s |
| enrollment | `python -m pytest tests/ml/init_setup/{test_providers,test_qualify_provider_compose_runtime}.py -q -rs` | 0 | 28 | 0 | 0 | 0 | 0.53 s |
| openapi | `python -m pytest tests/ml/{test_openapi_contract,test_openapi_export}.py -q` | 0 | 35 | 0 | 0 | 0 | 5.58 s |
| sqlite | `python -m pytest tests/ml tests/test_boundaries.py -q -rs (SQLite)` | 0 | 2750 | 0 | 0 | 39 | 305.75 s |
| postgres | `python -m pytest tests/ml tests/test_boundaries.py -q -rs (PostgreSQL with identity and required serving recovery)` | 0 | 2767 | 0 | 0 | 22 | 365.13 s |
| bundle | `python scripts/export_openapi.py --verify-only --output-dir <export>` | 0 | — | — | — | — | 0 s wall |
| frontend-verify-codegen | `npm --prefix frontend run verify:codegen` | 0 | — | — | — | — | 2 s wall |
| frontend-typecheck | `npm --prefix frontend run typecheck` | 0 | — | — | — | — | 7 s wall |
| frontend-test | `REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 npm --prefix frontend test` | 0 | 416 | 0 | 0 | 0 | 24.53s |
| frontend-build | `npm --prefix frontend run build` | 0 | — | — | — | — | 8 s wall |
| browser-default | `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e (default fixture)` | 0 | 7 | 0 | 0 | 0 | 9.7s |
| browser-oracle | `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e -- --grep 'actual discovery-only fixture: oracle'` | 0 | 1 | 0 | 0 | 0 | 1.4s |
| browser-s3 | `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e -- --grep 'actual discovery-only fixture: s3'` | 0 | 1 | 0 | 0 | 0 | 1.4s |
| ruff | `python -m ruff check <changed Python files>` | 0 | — | — | — | — | 0 s wall |
| mypy | `python -m mypy --strict --follow-imports=silent <four changed production modules>` | 0 | — | — | — | — | 3 s wall |
| pyflakes | `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py scripts/qualify_provider_compose_runtime.py` | 0 | — | — | — | — | 2 s wall |
| boundaries | `python scripts/check_boundaries.py` | 0 | — | — | — | — | 0 s wall |
| check-ingestion | `python scripts/check_ingestion.py` | 0 | — | — | — | — | 1 s wall |

The real HTTP export also ran on baseline `de07bc8` with the same factory
profile (`test_live_network_http_export_against_real_management_and_gateway_factories`,
exit 0, 1 passed, 0 failed, 0 skipped in 2.52 s).
The two returned OpenAPI documents are byte-identical across baseline and FIX01.
Management has SHA-256 `48cb2202f2763ceb358d429a879e0b8a437b6acf5c6dec77a2a4fb073fd00be4` and Prediction has
`21040049ba0473394ae37478d7b71a6e9565504176fa2c86d70a48b046a488be`. Local bundle provenance records `UNVERIFIED`
deployment status as expected for a local export. Candidate test provenance
comes from the clean archive and Git verification. All five owned service
listeners and all three browser fixture ports were released.

**focused skip reasons**

- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled

**catalog skip reasons**

- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled

**s3-acquisition skip reasons**

- [1] tests/ml/ingestion/s3/test_s3_live.py:145: DIE_S3_LIVE_CONFIG is not enrolled

**sqlite skip reasons**

- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
- [2] tests/ml/tracking_fixture.py:24: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/ebm/test_realdata_e2e.py:86: Requires the disposable backend stack
- [1] tests/ml/ingestion/oracle/test_oracle_live.py:79: DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
- [1] tests/ml/ingestion/s3/test_s3_live.py:145: DIE_S3_LIVE_CONFIG is not enrolled
- [1] tests/ml/ingestion/test_databricks_live.py:28: Requires approved Databricks fixture, OAuth secret files and PostgreSQL
- [1] tests/ml/integration/test_backend_stack.py:75: Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
- [1] tests/ml/integration/test_receiver.py:31: Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
- [1] tests/ml/integration/test_receiver.py:208: Disposable RabbitMQ, Redis and MLflow are required
- [2] tests/ml/test_experiment_tracking.py:125: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:189: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:230: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:286: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:437: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_identity_sql.py:163: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:196: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:244: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:282: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:351: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:443: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:484: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:502: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:545: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:592: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:723: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:780: Dedicated disposable PostgreSQL test environment not enrolled
- [2] tests/ml/test_identity_sql.py:851: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:932: Dedicated disposable PostgreSQL test environment not enrolled
- [2] tests/ml/serving_fixture.py:45: Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
- [1] tests/ml/test_mlflow_network_contract.py:102: Requires disposable HTTP MLflow

**postgres skip reasons**

- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
- [2] tests/ml/tracking_fixture.py:24: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/ebm/test_realdata_e2e.py:86: Requires the disposable backend stack
- [1] tests/ml/ingestion/oracle/test_oracle_live.py:79: DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
- [1] tests/ml/ingestion/s3/test_s3_live.py:145: DIE_S3_LIVE_CONFIG is not enrolled
- [1] tests/ml/ingestion/test_databricks_live.py:28: Requires approved Databricks fixture, OAuth secret files and PostgreSQL
- [1] tests/ml/integration/test_backend_stack.py:75: Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
- [1] tests/ml/integration/test_receiver.py:31: Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
- [1] tests/ml/integration/test_receiver.py:208: Disposable RabbitMQ, Redis and MLflow are required
- [2] tests/ml/test_experiment_tracking.py:125: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:189: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:230: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:286: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:437: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_mlflow_network_contract.py:102: Requires disposable HTTP MLflow

## G. Actual MinIO qualification

| Evidence class | Status |
|---|---|
| Controlled pinned SDK and verified TLS | `CONTROLLED_SDK_QUALIFIED`. Actual SDK wire and Management tests exercised both modes with stable synthetic sample objects. |
| Disposable MinIO on this candidate | `BLOCKED` (FIX-AC34 and AC47). Docker 29.9.2 with VFS and Compose 2.40.3 reported 226 MiB free on the overlay containing its data-root parent. Both `minio/minio:latest` and `minio/mc:latest` were absent. The documented local Docker preflight requires 16 GiB. No actual server version or MinIO image was observed. |
| Full container Backend Stack | `BLOCKED` locally (FIX-AC35 and AC48). The same storage preflight prevents building and running the candidate's acceptance images. The unmodified candidate-bound Backend Stack in `.github/workflows/ml-ci.yml` remains the mandatory gate with zero failures, errors and skips. |
| Approved live provider site | `SITE_QUALIFICATION_PENDING`. No approved site fixture was used. |

Executed preflight commands were `docker info`, `docker compose version`, `df -m /home/dockerd`, `docker image inspect` for the two disposable images and `python -m scripts.qualify_provider_compose_runtime --help`.

The extended Compose procedure provisions the fixture, checks the form-style raw SDK listing for the exact server, and checks cross-operation decoded identity, pagination, folder marker and virtual prefix behavior, the encoded root, TLS, sibling denial, isolation and cleanup. The procedure adds MinIO version, running image provenance, the enrolled mode and CA digest to the private report. The existing candidate image and SDK evidence apply. Its optional live execution remains blocked here. [Existing Compose procedure](docs/deployment/multi-source-integrated-qualification.md#3-provider-enabled-docker-compose-runtime-q2) · [Discovery qualification checklist](docs/deployment/independent-data-exploration-qualification.md#qualify-s3-exact-lookup-and-search)

## H. Acceptance criteria

| ID | Status | Evidence |
|---|---|---|
| FIX-AC01 | PASS | Remote preflight and ancestry include all five IDE-PR04 commits. |
| FIX-AC02 | PASS | Actual pinned TLS cases F01-A/B on the baseline, including misidentified and collapsed keys. |
| FIX-AC03 | PASS | Baseline Q01 exact/search rejection, preserved by candidate default-mode TLS tests. |
| FIX-AC04 | PASS | Cumulative scope comparison, boundary checks and complete local contracts. |
| FIX-AC05 | PASS | Discovery-only enumeration and parser exercised by startup and offline import tests. |
| FIX-AC06 | PASS | Omitted configuration in parser, Browse, SDK and existing enrollment tests. |
| FIX-AC07 | PASS | Explicit form-mode parse, offline import and real Management roundtrip. |
| FIX-AC08 | PASS | Invalid values, null, non-string types and unrelated field rejection tests. |
| FIX-AC09 | PASS | Acquisition ConnectionConfig, worker, digest and serialization have no diff. Acquisition rejects the new field. |
| FIX-AC10 | PASS | Native dedicated-credential, disabled-profile, private import and setup tests. |
| FIX-AC11 | PASS | Shared listing parser, paired all-operation Management HTTPS roundtrips. |
| FIX-AC12 | PASS | Bare plus rejection in strict decoder, Browse and exact/search baseline-regression TLS cases. |
| FIX-AC13 | PASS | Explicit form decoding and real Management readback of a space key over TLS. |
| FIX-AC14 | PASS | `%2B` and original space/plus coexistence in both Management roundtrips. |
| FIX-AC15 | PASS | Pure and wire tests retain literal `%2B`, `%20`, `%2F` and `%25`. |
| FIX-AC16 | PASS | Decoder, response-envelope and ingress malformed-input tests. |
| FIX-AC17 | PASS | Pure tests for 1,024-byte boundary and control rejection plus application domain regressions. |
| FIX-AC18 | PASS | Literal whitespace and Unicode in both modes, including combining text and legitimate U+FFFD. |
| FIX-AC19 | PASS | Real TLS marker, virtual prefix, object and echoed prefix assertions. |
| FIX-AC20 | PASS | Pinned wire ETag and literal provider token roundtrip assertions in both modes. |
| FIX-AC21 | PASS | Stable synthetic space, plus and literal percent records have distinct keys and sizes. |
| FIX-AC22 | PASS | Both enrolled modes exercise Browse, Exact Lookup and Scoped Search through Management HTTPS provider. |
| FIX-AC23 | PASS | All S3 routes reject malformed encodings and ambiguous repeat parameters before provider calls. |
| FIX-AC24 | PASS | Encoded space/plus root roundtrip, distinct root physical zero calls, existing relevant-scope revocation. |
| FIX-AC25 | PASS | Baseline-regression wire cases, unified evidence and duplicate validation, sanitized SDK/runtime errors. |
| FIX-AC26 | PASS | Unchanged signed request builder and guard, existing signed path, TLS and oversize tests. |
| FIX-AC27 | PASS | Both modes cover literal token and cross-connection pages. Existing isolation suite covers operation/query/limit, tenant, actor, policy, expiry, eviction and restart. |
| FIX-AC28 | PASS | Both modes under boto3/botocore 1.42.42 with actual loopback HTTPS and pinned-handler inspection. |
| FIX-AC29 | PASS | Dedicated S3 and Oracle shared runtime cancellation tests. |
| FIX-AC30 | PASS | All eight NativeRuntime isolation tests retain unchanged cleanup/capacity checks. IDE-PR01 FIX02 runtime checks remain closed. |
| FIX-AC31 | PASS | Complete SQLite, PostgreSQL with serving recovery, and Catalog. |
| FIX-AC32 | PASS | S3 acquisition suite and both full local ML contract profiles. |
| FIX-AC33 | PASS | Identical-profile runtime OpenAPI compare, frontend codegen and Chromium. |
| FIX-AC34 | BLOCKED | Actual disposable TLS MinIO preflight failed on storage and absent images. |
| FIX-AC35 | BLOCKED | Full Backend Stack storage blocker. Exact candidate CI evidence pending. |
| FIX-AC36 | PASS | Exact executable SHA, verified final branch, test and scope evidence. |

### Updated IDE-PR04 acceptance matrix

Evidence below refers to the FIX01 candidate. Original tests named here ran as part of the current ledger.

| ID | Status | Current evidence |
|---|---|---|
| AC01 | PASS | Verified master and the five-commit original IDE-PR04 feature ancestry. |
| AC02 | PASS | Historical evidence above, unchanged FIX02 regression files and the final native isolation suite. |
| AC03 | PASS | Production diff and both architecture boundary gates. No new service, database or worker. |
| AC04 | PASS | Browse DTO and valid inputs preserved. Deliberate malformed URI and response identity hardening covered by FIX-AC12 and FIX-AC23. |
| AC05 | PASS | Distinct operation fields and shared HTTP identity validation tested for all three routes. |
| AC06 | PASS | `test_exact_http_evidence` and real HTTP OpenAPI export of `verify_s3_catalog_object`. |
| AC07 | PASS | Both modes return the exact Unicode and percent-bearing key over pinned SDK TLS. |
| AC08 | PASS | Empty and nonmatching complete cases in `test_exact_http_evidence`. |
| AC09 | PASS | Truncated no-match case in `test_exact_http_evidence`. |
| AC10 | PASS | Duplicate and out-of-scope evidence in `test_exact_http_evidence` and malformed response wire guards. |
| AC11 | PASS | Virtual-prefix-only status in `test_exact_http_evidence` and `test_folder_marker_requires_exact_contents_record`. |
| AC12 | PASS | Controlled marker and virtual-prefix tests in both modes. Actual server behavior remains AC47. |
| AC13 | PASS | `test_authorization_and_revocation` verifies zero provider calls on unauthorized exact keys. |
| AC14 | PASS | HTTP search tests and real HTTP OpenAPI export of `search_s3_catalog_objects`. |
| AC15 | PASS | `test_effective_prefix_does_not_authorize_parent`, explicit root-grant and distinct input validation cases. |
| AC16 | PASS | TLS captures for the new operations show the signed literal remote Prefix. |
| AC17 | PASS | Literal search ignores deeper descendants and the TLS guard enforces slash delimiter. |
| AC18 | PASS | Literal matching across both modes including percent, plus, spaces, Unicode and normalization-sensitive identities. |
| AC19 | PASS | New decode matrix, actual pinned SDK wire roundtrips and baseline handler inspection. |
| AC20 | PASS | Object marker and CommonPrefixes tested as separate result fields. |
| AC21 | PASS | Relevant-scope revocation and out-of-scope metadata tests. |
| AC22 | PASS | `test_literal_search_children_and_filtered_empty_continuation` checks empty filtered page and next-page provider token. |
| AC23 | PASS | `test_cursor_isolation_expiry_eviction_and_restart`, in both directions. |
| AC24 | PASS | Original tenant, actor, bucket and query isolation tests plus cross-connection rejection between enrolled modes. |
| AC25 | PASS | Same cursor isolation test changes directory, name or page size. |
| AC26 | PASS | Relevant grant change invalidates the cursor and revocation withholds in-flight readback. |
| AC27 | PASS | Deterministic expiry and 1,024-handle eviction test. Existing registry locking remains in use. |
| AC28 | PASS | Invalid, expired and restart-isolated cursor rejection in the HTTP test with provider call counts. |
| AC29 | PASS | Original public cursor interface and complete opaque plus/space/percent provider token roundtrip. |
| AC30 | PASS | Repeated private token and malformed continuation tests. |
| AC31 | PASS | Signed request and wire checks permit only ListObjectsV2. |
| AC32 | PASS | `test_guard_bucket_root_for_virtual_host_and_operation_specific_query`. |
| AC33 | PASS | Signed HTTPS guard, pinned-SDK TLS trust tests and unchanged dedicated credential loader. |
| AC34 | PASS | `test_new_query_transport_rejects_bad_responses` and signed destination guards. |
| AC35 | PASS | Bounded response/timeout wire assertions and existing NativeRuntime deadline assertions. |
| AC36 | PASS | `test_s3_disconnect_releases_shared_capacity` runs separately for the exact and search routes. |
| AC37 | PASS | Same real process tests verify Oracle occupies the peer slot, S3 exits physically and capacity is reusable. |
| AC38 | PASS | Git diff verifies production NativeRuntime and the historical FIX02/Oracle cancellation tests have no diff. |
| AC39 | PASS | Valid Browse requests and acquisition contracts preserved. Ambiguous Browse response now fails closed by design. |
| AC40 | PASS | Dedicated Databricks and Oracle regressions in the ledger. |
| AC41 | PASS | `test_production_discovery_profiles_are_independent`, all eight enablement combinations. |
| AC42 | PASS | Real factory matrix checks no database writes and no acquisition enrollment. |
| AC43 | PASS | Byte-identical Management and Prediction OpenAPI, candidate bundle, frontend codegen and typecheck. |
| AC44 | PASS | Complete SQLite and PostgreSQL with required serving recovery, plus Catalog and existing native safety suites. |
| AC45 | PASS | Full frontend and mandatory Chromium computed style, plus controlled native-discovery browser profiles. |
| AC46 | PASS | Both modes verified with real pinned SDK and controlled TLS. |
| AC47 | BLOCKED | Actual disposable MinIO blocked by the Docker storage and absent image preflight. |
| AC48 | BLOCKED | Full container Backend Stack blocked locally. Candidate-bound hosted evidence pending. |
| AC49 | PASS | FIX01 ledger and final branch verification with site obligations recorded. |

## I. Compatibility notes

Existing discovery files load with `strict_percent`. This now makes Browse return the established sanitized unavailable error for ambiguous response identity. Listings lacking the requested URL encoding declaration or carrying contradictory listing metadata also yield unavailable. Ordinary valid response shapes and all existing Operation IDs are preserved.

Correctly enrolled form-style providers support both spaces and literal plus characters. Verify the exact deployed release and addressing mode against real wire evidence before selecting form mode. Management uses one mode for the life of the process. Use the existing approved configuration rollout and begin pagination again after replacement. Incorrect enrollment of a provider with a different encoding convention can misidentify objects, even if the wire response is otherwise valid. The application uses only the approved configured mode.

## J. Git delivery

| Item | Revision or state |
|---|---|
| Original master | `7f9924b613f3eb0f45c27028a49abf4ebaede7bf` |
| Selected feature baseline | `de07bc860b677553c55137d73eb881b32c4ff52b` |
| Prior executable candidate | `d596ccdb75b1c32579418d0bbe0d9e9c3e411ee7` |
| FIX01 executable and test candidate | `d712cba3682160fc1c4a0c4cceb73e9ec36c3ef0` |
| Final delivery HEAD | Documentation/manifest commit containing this file. Resolve with `git log -1 --format=%H -- IDE_PR04_FIX01_S3_METADATA_ENCODING_DELIVERY_REPORT.md`. The delivery message records the independently matched local and remote SHA. |
| Remote branch | `origin/feature/ide-s3-object-discovery` |
| Working tree | Clean after final commit and push. |

The executable commit changes `bootstrap/catalog_wiring.py`, `bootstrap/provider_configuration.py`, `src/api/catalog/native.py`, `src/infrastructure/catalog/s3_metadata.py`, and `scripts/qualify_provider_compose_runtime.py`. It adds `tests/ml/catalog/test_s3_metadata_encoding.py` and extends `tests/ml/catalog/test_s3_object_verification.py`, `tests/ml/init_setup/test_providers.py` and `tests/ml/init_setup/test_qualify_provider_compose_runtime.py`. The final commit records documentation, both candidate reports and the generated manifest. The executable candidate and delivery HEAD are compared independently.
