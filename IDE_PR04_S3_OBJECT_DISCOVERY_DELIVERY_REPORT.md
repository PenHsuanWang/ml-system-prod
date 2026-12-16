# IDE-PR04 S3 Object Discovery Delivery Report

The interface and acceptance evidence below describe the original IDE-PR04
candidate. IDE-PR04-FIX01 supplies current encoding behavior and the updated
AC01–AC49 results for its own candidate. AC47 and AC48 remain open.
[FIX01 delivery report](IDE_PR04_FIX01_S3_METADATA_ENCODING_DELIVERY_REPORT.md)

## A. Executive summary

IDE-PR04 adds exact authorized S3 object metadata verification and single-directory literal-prefix search. Both operations use the existing isolated Catalog runtime and ListObjectsV2. The existing browser continues to use the browse contract.

The fetched master tip was `7f9924b613f3eb0f45c27028a49abf4ebaede7bf`, the PR #96 merge. It matched the requested baseline. The executable candidate is `d596ccdb75b1c32579418d0bbe0d9e9c3e411ee7`.

The prior IDE-PR03 report recorded 42 of 42 acceptance criteria passing on its candidate, five workflows, 12 passing jobs and four conditional skips. Its hosted Backend Stack reported 2,563 passes, zero failures, errors or skips, EBM Live PASS, the Oracle cancellation cases and eight NativeRuntime cases. Kubernetes reported 12 passing checks. `IDE_PR01_FIX02_CI_CLOSED` remains the historical disposition. [PR #96](https://github.com/PenHsuanWang/ml-system-prod/pull/96) · [Backend Stack](https://github.com/PenHsuanWang/ml-system-prod/actions/runs/49601769738/job/152752862277) · [Kubernetes](https://github.com/PenHsuanWang/ml-system-prod/actions/runs/49601769929/job/152746739139)

**Disposition: `IDE_PR04_READY_FOR_REVIEW`.** The controlled implementation and regression gates passed. AC47 and AC48 remain blocked locally by the available Docker storage. `SITE_QUALIFICATION_PENDING` remains in effect.

## B. Architecture

Management authenticates the caller through the existing Catalog router and calls `S3Discovery` through the existing HTTP disconnect wrapper. The application validates scope, runs `S3MetadataProvider` through the shared Oracle/S3 NativeRuntime, then revalidates the relevant grants and projects metadata. A spawned worker reads dedicated enrollment credentials and issues one bounded signed request through the existing approved transport.

The production diff is confined to two new domain queries and one result, their application methods, the S3 listing parser and request guard, and two additive Management routes. Production NativeRuntime, enrollment, policy storage, legacy Databricks/Oracle, S3 acquisition, Oracle cancellation tests, FIX02, frontend, ML lifecycle, persistence, operator deployment and CI were preserved. [Discovery architecture](docs/architecture/IDE_DEVELOPMENT_BLUEPRINT_v2.0.md)

## C. Domain and API contracts

| Operation | Inputs | Remote listing | Result |
|---|---|---|---|
| Exact lookup | Bucket and exact nonempty key, at most 1,024 UTF-8 bytes | Full key as Prefix, slash delimiter, MaxKeys 2, no continuation | `found`, `not_visible` or `inconclusive`, with one item on `found` |
| Scoped search | Bucket, authorized directory prefix, nonempty literal slash-free name prefix, limit 1–100 (default 25), optional opaque cursor | Directory plus name as Prefix, slash delimiter, requested limit | Immediate child objects and virtual prefixes in separate fields |
| Browse | Existing ObjectQuery and cursor | Existing directory Prefix, delimiter and page controls | Existing response and route |

A complete, consistent page without an exact Contents record returns `not_visible` for the enrolled identity. A truncated no-match page, duplicate exact record, inconsistent scope evidence or same-key virtual-prefix-only result is `inconclusive`. An exact Contents record for a folder-marker key ending in slash can establish `found`. A listing that exposes the path only through CommonPrefixes cannot verify a marker. Each exact request reads one page regardless of truncation. Neither result establishes object-body readability or an immutable version. ETag is opaque and `version_discovery` is `unavailable`.

An allowed empty directory requires an explicit bucket-root grant. Search filters foreign keys and deeper descendants and preserves valid remote progress through a filtered-empty page. Each 43-character opaque cursor binds tenant, actor, connection, bucket, operation, directory, literal name, limit and relevant grants. The existing synchronized process-local store retains up to 1,024 handles for five minutes. Clients restart search after process restart, expiry or eviction. The server rejects an immediately repeated private continuation and malformed truncation evidence before issuing another cursor.

Example exact request and response using synthetic metadata:

```http
GET /api/v1/catalog/native/s3/shared/object?bucket=sample-data&key=equipment%2Frtp%2Ftrace.parquet
```

```json
{
  "status": "found",
  "bucket": "sample-data",
  "key": "equipment/rtp/trace.parquet",
  "item": {"key": "equipment/rtp/trace.parquet", "size": 1024, "last_modified": null, "etag": null},
  "version_discovery": "unavailable"
}
```

Example literal search and response:

```http
GET /api/v1/catalog/native/s3/shared/objects/search?bucket=sample-data&prefix=equipment%2Frtp%2F&name_prefix=trace_&limit=25
```

```json
{
  "prefixes": ["equipment/rtp/trace_archive/"],
  "objects": [{"key": "equipment/rtp/trace_001.parquet", "size": 1024, "last_modified": null, "etag": null}],
  "limit": 25,
  "next_cursor": null,
  "has_more": false,
  "version_discovery": "unavailable"
}
```

The new endpoints use the existing redacted errors for input validation, invalid cursors, denial, optional unavailable providers, runtime capacity/timeout and upstream errors. A family absent from an unmounted native router retains the ordinary route 404. [API guide](docs/multi-source-catalog-discovery.md#s3-exact-object-lookup-and-prefix-search)

## D. Security evidence

The existing `ml:catalog:read` scope and `s3-discovery-v1` policy must authorize the tenant, actor, connection, bucket and slash-delimited root. Exact lookup checks the full requested key. Search checks the directory before appending a name prefix. Scope differences detected on readback withhold the response. No private token, credential or external provider error is returned.

The send boundary validates the actual signed GET, exact HTTPS authority and bucket path, and the multiset of ListObjectsV2 parameters, including delimiter, bounded size, effective prefix and `encoding-type=url`. Exact lookup cannot enter the SDK with a continuation. The worker uses dedicated file-backed credentials, validated CA trust, bounded response size, one SDK attempt and the existing shared deadline. It rejects redirects, extra query parameters, cross-bucket requests and object or version operations. A regression guard includes both path-style and virtual-hosted destination shapes. Controlled TLS wire tests use path style.

The URI check rejects malformed UTF-8 bytes even when the HTTP parser would replace those bytes with U+FFFD. Controlled repro returned a successful response for malformed URI in both operations before the guard (2 failures in 1.16 s). Both cases passed after the guard (2 passed in 0.56 s), including successful reads of legitimately encoded U+FFFD. The pinned SDK wire test verifies exact-once decoding for literal percent sequences, encoded plus, whitespace, Unicode and dot segments. Matching stays case-sensitive without path or Unicode normalization.

**Provider compatibility finding.** MinIO's published URL encoder writes bare `+` for space and percent-encodes a literal plus. On a controlled pinned-SDK TLS response, a bare plus previously projected as a literal plus (1 expected-rejection test failed in 1.16 s). Both new operations now reject the ambiguous encoding instead of guessing an object identity. Encoded `%2B` and `%20` remain valid, and the focused wire rerun passed (4 tests in 2.59 s). On a server with form-style output, a returned key or echoed prefix containing a space may therefore yield upstream-unavailable. A separate pinned-SDK TLS check against master `7f9924b6` reproduced the legacy Browse behavior (1 passed, exit 0, 0.63 s). The synthetic space key encoded as `equipment/trace+file` was returned as a literal-plus key. On a server using this convention, legacy Browse can therefore display a misleading key. This finding is tracked separately from the two new endpoints. [MinIO encoder](https://github.com/minio/minio/blob/7aac2a2c5b7c882e68c1ce017d8256be2feea27f/cmd/api-utils.go) · [MinIO list response encoder](https://github.com/minio/minio/blob/7aac2a2c5b7c882e68c1ce017d8256be2feea27f/cmd/api-response.go)

## E. Runtime qualification

The existing shared per-Management runtime uses two physical worker slots and a 30-second ceiling by default. Controlled ASGI requests exercise both new S3 routes with real spawned processes while an Oracle worker occupies the peer slot. An HTTP disconnect cancels the corresponding S3 operation. The tests verify actual child exit, physical occupancy and reuse of the freed slot while Oracle remains in flight. The existing native cleanup, timeout and recovery tests and Oracle table verification suite ran separately. The production runtime and historical FIX02 tests have no diff.

The real Management factory matrix checks all eight combinations of Databricks, Oracle and S3 discovery, including acquisition-disabled operation and no database writes from discovery. Chromium ran the unchanged supported Native Discovery browser profile with built frontend assets and the real controlled fixtures. The default, Oracle-only and S3-only runs are recorded in the regression ledger. The two new HTTP operations are tested directly through Management; no new browser controls were introduced.

## F. Protocol and MinIO evidence

| Evidence class | Result and scope |
|---|---|
| Controlled SDK | CONTROLLED_SDK_QUALIFIED. Pinned boto3/botocore 1.42.42. Operation-specific signed-send checks, one allowed ListObjectsV2 boundary, malformed metadata and cursor handling. |
| Controlled TLS wire | Pinned SDK over loopback HTTPS with a disposable CA. Verification of literal names, exact metadata and pages, timeout, oversized response, redirect and mismatched trust rejection. Oracle SDK 3.4.2 was used for the Oracle regression. |
| Actual disposable MinIO | BLOCKED. Docker 29.9.2 uses VFS and Compose is 2.40.3. The overlay containing the Docker data-root parent had 233–238 MiB available, below the documented 16 GiB qualification preflight. The disposable MinIO images (`minio/minio:latest` and `minio/mc:latest`) and candidate provider image were absent. The existing Compose qualification CLI and provisioning helper were inspected. No image build, pull or project was started. There is no observed server version. |
| Enterprise MinIO or AWS S3 | NOT_RUN. No approved private site fixture was used. |
| Full container Backend Stack | BLOCKED locally by the same storage preflight. Pending candidate-bound hosted CI using `.github/workflows/ml-ci.yml` and its unmodified `compose.ml.acceptance.yaml` and acceptance checks. The host-side contract suite and historical Backend Stack are separate evidence. |

After provisioning adequate Docker storage and approved disposable images, use the existing `scripts.qualify_provider_compose_runtime --with-disposable-minio` setup and the site fixture checklist to qualify the two read-only endpoints. Record actual server version and behavior for both forms of the encoded key, including whitespace and the folder-marker/subprefix distinction. [Provider-enabled Compose procedure](docs/deployment/multi-source-integrated-qualification.md#3-provider-enabled-docker-compose-runtime-q2) · [Discovery qualification checklist](docs/deployment/independent-data-exploration-qualification.md#qualify-s3-exact-lookup-and-search)

## G. Regression ledger

All rows use executable candidate
`d596ccdb75b1c32579418d0bbe0d9e9c3e411ee7`. Local Linux verification used
Python 3.12.14, Chromium 156.0.8078.79, Node 24.22.3 and npm 11.19.1. The
full SQLite and PostgreSQL profiles used private local RabbitMQ 4.0.5 and
Redis 8.0.2. PostgreSQL 17.12 used the migrated schema, separate integration
variables for Identity readers/writer and required serving recovery. The
host had four CPU cores by quota and a 32 GiB memory limit. Pytest runs
recorded JUnit XML and skip reasons outside Git. The Chromium fixtures were
started with the supported `tests.ml.catalog.native_browser_fixture` and
real built frontend assets.

| Gate | Command | Exit | Passed | Failed | Errors | Skipped | Duration |
|---|---|---:|---:|---:|---:|---:|---:|
| s3-focused | `python -m pytest tests/ml/catalog/{test_s3_object_verification,test_native_discovery,test_native_discovery_sdk}.py -q -rs` | 0 | 90 | 0 | 0 | 2 | 38.45 s |
| native-oracle | `python -m pytest tests/ml/catalog/{test_native_runtime_isolation,test_oracle_table_verification}.py -q -rs` | 0 | 51 | 0 | 0 | 0 | 40.11 s |
| catalog | `python -m pytest tests/ml/catalog -q -rs` | 0 | 295 | 0 | 0 | 2 | 101.29 s |
| boundaries | `python -m pytest tests/test_boundaries.py -q` | 0 | 162 | 0 | 0 | 0 | 0.94 s |
| databricks | `python -m pytest tests/ml/catalog/{test_databricks_table_verification,test_databricks_metadata,test_catalog_authorization,test_catalog_api}.py -q -rs` | 0 | 110 | 0 | 0 | 0 | 16.73 s |
| s3-acquisition | `python -m pytest tests/ml/ingestion/s3 -q -rs` | 0 | 94 | 0 | 0 | 1 | 26.20 s |
| multi-source | `python -m pytest tests/ml/ingestion/{test_multi_source_approval,test_source_management}.py tests/ml/integration/{test_multi_source_operations,test_multi_source_lifecycle}.py -q` | 0 | 90 | 0 | 0 | 0 | 35.45 s |
| openapi | `python -m pytest tests/ml/{test_openapi_contract,test_openapi_export}.py -q` | 0 | 35 | 0 | 0 | 0 | 14.38 s |
| sqlite | `python -m pytest tests/ml tests/test_boundaries.py -q -rs (SQLite profile)` | 0 | 2637 | 0 | 0 | 39 | 666.68 s |
| postgres | `python -m pytest tests/ml tests/test_boundaries.py -q -rs (PostgreSQL profile with serving recovery required)` | 0 | 2654 | 0 | 0 | 22 | 362.01 s |
| bundle | `python scripts/export_openapi.py --verify-only --output-dir <candidate-contracts>` | 0 | — | — | — | — | 0 s wall |
| frontend-verify-codegen | `npm --prefix frontend run verify:codegen` | 0 | — | — | — | — | 6 s wall |
| frontend-typecheck | `npm --prefix frontend run typecheck` | 0 | — | — | — | — | 22 s wall |
| frontend-test | `REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 npm --prefix frontend test` | 0 | 416 | 0 | 0 | 0 | 55.65 s |
| frontend-build | `npm --prefix frontend run build` | 0 | — | — | — | — | 22 s wall |
| browser-default | `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e (default fixture)` | 0 | 7 | 0 | — | 0 | 25.2s |
| browser-oracle | `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e -- --grep 'actual discovery-only fixture: oracle'` | 0 | 1 | 0 | — | 0 | 3.2s |
| browser-s3 | `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e -- --grep 'actual discovery-only fixture: s3'` | 0 | 1 | 0 | — | 0 | 6.0s |
| ruff | `python -m ruff check <all eight changed Python modules>` | 0 | — | — | — | — | 0 s wall |
| mypy | `python -m mypy --strict --follow-imports=silent <four changed production modules>` | 0 | — | — | — | — | 1 s wall |
| pyflakes | `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | 0 | — | — | — | — | 11 s wall |
| check-boundaries | `python scripts/check_boundaries.py` | 0 | — | — | — | — | 2 s wall |
| check-ingestion | `python scripts/check_ingestion.py` | 0 | — | — | — | — | 7 s wall |

An identical-profile real Management/Gateway HTTP export from master
(`7f9924b6`) independently passed the real HTTP export test with exit 0
(1 passed, 0 failed, 0 skipped, 6.99 s). The comparison preserved
all 80 baseline paths and 120 schemas and found exactly two additive S3 GET
operations. The Prediction contract is byte-identical. Candidate types were
generated in a clean archive, verified deterministically and typechecked
with the unchanged application. Their local contract manifest records
`UNVERIFIED` deployment provenance as expected for a local export. Source
provenance was captured separately in Git and the candidate test ledger.


**s3-focused skip reasons**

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

The PostgreSQL retry stopped all five owned fixture listeners. The three Chromium fixtures also stopped and released their ports.

Earlier runs interrupted by changes to URI validation, provider encoding
or the fixture literal are retained as diagnostic attempts. The original
PostgreSQL run stopped during an environment restart. The completed SQLite
result was retained, and the PostgreSQL profile was restarted with fresh
local fixtures on the same commit.

## H. Acceptance matrix

| ID | Status | Executed evidence |
|---|---|---|
| AC01 | PASS | Fetch and Git ancestry. Selected master equals the verified PR #96 merge. |
| AC02 | PASS | Historical evidence above, unchanged FIX02 regression files and the final native isolation suite. |
| AC03 | PASS | Production diff and both architecture boundary gates. No new service, database or worker. |
| AC04 | PASS | `test_utf8_lengths_and_existing_browse_query_semantics` and the existing native discovery suite. |
| AC05 | PASS | `test_invalid_http_parameters_do_not_reach_provider` and `test_malformed_uri_utf8_cannot_alias_a_literal_key`. |
| AC06 | PASS | `test_exact_http_evidence` and real HTTP OpenAPI export of `verify_s3_catalog_object`. |
| AC07 | PASS | Exact Unicode and literal percent identity in `test_new_s3_queries_pinned_tls_wire`. |
| AC08 | PASS | Empty and nonmatching complete cases in `test_exact_http_evidence`. |
| AC09 | PASS | Truncated no-match case in `test_exact_http_evidence`. |
| AC10 | PASS | Duplicate and out-of-scope evidence in `test_exact_http_evidence` and malformed response wire guards. |
| AC11 | PASS | Virtual-prefix-only status in `test_exact_http_evidence` and `test_folder_marker_requires_exact_contents_record`. |
| AC12 | PASS | Actual Contents marker and virtual-only behavior in controlled tests. Live server behavior is AC47. |
| AC13 | PASS | `test_authorization_and_revocation` verifies zero provider calls on unauthorized exact keys. |
| AC14 | PASS | HTTP search tests and real HTTP OpenAPI export of `search_s3_catalog_objects`. |
| AC15 | PASS | `test_effective_prefix_does_not_authorize_parent`, explicit root-grant and distinct input validation cases. |
| AC16 | PASS | TLS captures for the new operations show the signed literal remote Prefix. |
| AC17 | PASS | Literal search ignores deeper descendants and the TLS guard enforces slash delimiter. |
| AC18 | PASS | Literal search and pinned SDK wire tests cover case, Unicode, percent, space and plus. Ambiguous response encodings are refused. |
| AC19 | PASS | `test_new_s3_queries_pinned_tls_wire` and `test_new_search_rejects_ambiguous_bare_plus_on_tls_wire`. |
| AC20 | PASS | Object marker and CommonPrefixes tested as separate result fields. |
| AC21 | PASS | Relevant-scope revocation and out-of-scope metadata tests. |
| AC22 | PASS | `test_literal_search_children_and_filtered_empty_continuation` checks empty filtered page and next-page provider token. |
| AC23 | PASS | `test_cursor_isolation_expiry_eviction_and_restart`, in both directions. |
| AC24 | PASS | Same cursor isolation test rejects tenant, actor, connection and bucket changes before fetch. |
| AC25 | PASS | Same cursor isolation test changes directory, name or page size. |
| AC26 | PASS | Relevant grant change invalidates the cursor and revocation withholds in-flight readback. |
| AC27 | PASS | Deterministic expiry and 1,024-handle eviction test. Existing registry locking remains in use. |
| AC28 | PASS | Invalid, expired and restart-isolated cursor rejection in the HTTP test with provider call counts. |
| AC29 | PASS | HTTP assertions on opaque handles and absence of provider tokens in responses and failures. |
| AC30 | PASS | Repeated private token and malformed continuation tests. |
| AC31 | PASS | Signed request and wire checks permit only ListObjectsV2. |
| AC32 | PASS | `test_guard_bucket_root_for_virtual_host_and_operation_specific_query`. |
| AC33 | PASS | Signed HTTPS guard, pinned-SDK TLS trust tests and unchanged dedicated credential loader. |
| AC34 | PASS | `test_new_query_transport_rejects_bad_responses` and signed destination guards. |
| AC35 | PASS | Bounded response/timeout wire assertions and existing NativeRuntime deadline assertions. |
| AC36 | PASS | `test_s3_disconnect_releases_shared_capacity` runs separately for the exact and search routes. |
| AC37 | PASS | Same real process tests verify Oracle occupies the peer slot, S3 exits physically and capacity is reusable. |
| AC38 | PASS | Git diff verifies production NativeRuntime and the historical FIX02/Oracle cancellation tests have no diff. |
| AC39 | PASS | Legacy native browse and independent S3 acquisition suites. Live provider cases remain separate. |
| AC40 | PASS | Dedicated Databricks and Oracle regressions in the ledger. |
| AC41 | PASS | `test_production_discovery_profiles_are_independent`, all eight enablement combinations. |
| AC42 | PASS | Real factory matrix checks no database writes and no acquisition enrollment. |
| AC43 | PASS | Real HTTP identical-profile contract comparison, bundle verification and candidate codegen/typecheck. |
| AC44 | PASS | Full local SQLite and PostgreSQL contract profiles, Catalog and native Oracle/FIX02. |
| AC45 | PASS | Full frontend and mandatory Chromium computed style, plus controlled native-discovery browser profiles. |
| AC46 | PASS | Executed pinned SDK and controlled TLS wire tests with positive and negative cases. |
| AC47 | BLOCKED | Actual disposable MinIO requires sufficient Docker image storage and a candidate provider image. |
| AC48 | BLOCKED | Full container Backend Stack not attempted after storage preflight. Candidate CI evidence pending. |
| AC49 | PASS | Git verification and candidate-bound reports with residual site obligations. |

## I. Remaining site qualification

`SITE_QUALIFICATION_PENDING`. IDE-PR06 must record the approved vendor version, addressing mode, actual list-only principal and tenant policy, trust configuration, production-like encoding including whitespace, TLS boundary, runtime resource limits and fully qualified cleanup. Confirm actual MinIO and AWS S3 compatibility only with authorized site fixtures. This package does not implement recursive search, object-body operations, version enumeration or IDE-PR05 unified explorer.

## J. Git delivery

The base review found no intervening master commits or pre-existing feature branch. Both initial and delivery ancestry checks found zero commits behind master.

| Item | Revision or state |
|---|---|
| Base | `7f9924b613f3eb0f45c27028a49abf4ebaede7bf` |
| Feature | `9a63d103236f4c7b69bf8fba4fc5fca573e5acf7` |
| Reject malformed query bytes | `02252d9d33d107cba58397310dcd0f6462adeefe` |
| Reject ambiguous provider encoding | `2d6428fd75f4486b957bb545d1ef573339cb3f88` |
| Executable and test candidate | `d596ccdb75b1c32579418d0bbe0d9e9c3e411ee7` |
| Final delivery HEAD | The documentation and manifest commit containing this report. Resolve with `git log -1 --format=%H -- IDE_PR04_S3_OBJECT_DISCOVERY_DELIVERY_REPORT.md`. The independently verified local and remote SHA is in the delivery message. |
| Remote branch | `origin/feature/ide-s3-object-discovery` |
| Working tree | The final tracked checkout is clean. |

Production changes are `src/domain/catalog/native.py`, `src/application/catalog/native.py`, `src/infrastructure/catalog/s3_metadata.py` and `src/api/catalog/native.py`. Tests are `tests/ml/catalog/test_s3_object_verification.py`, `tests/ml/catalog/test_discovery_foundation.py`, `tests/ml/catalog/test_native_discovery_sdk.py` and `tests/ml/test_openapi_export.py`. Documentation changes are this report, the Catalog guide, the IDE architecture blueprint and the independent qualification guide. `FILE-MANIFEST.json` is generated. The final change after the tested candidate is confined to those documentation files and the manifest.
