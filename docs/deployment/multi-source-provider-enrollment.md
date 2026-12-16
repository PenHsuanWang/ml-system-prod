# Deploy approved data providers

The platform supports independent Oracle SQL and S3-compatible acquisition and
Catalog discovery. File Batch and Databricks retain their existing contracts.
Installing SDKs does not grant provider access. Each enabled capability needs
approved metadata, a policy and a dedicated remote identity. Source registration
continues to use the existing Management API and immutable SQL Source Catalog.

## Prepare private enrollment

Use the provider DTOs and policy examples in [runtime source management](../runtime-source-management.md#manual-oracle-and-s3-enrollment)
and [native Catalog discovery](../multi-source-catalog-discovery.md#manual-enrollment).
Acquisition metadata uses `oracle-ingestion-enrollment-v1` or
`s3-ingestion-enrollment-v1`, with exact template and connection references.
The `exact-source-access-v1` policy pins each template digest. Discovery metadata
uses `oracle-discovery-connections-v1` or `s3-discovery-connections-v1`; its bounded
policy grants metadata access only. Use each adapter’s existing TLS endpoint
and private-file requirements. The setup validator recomputes logical template
digests, so editing a template under an existing grant fails validation.

Prepare owner-only regular input files on Linux. Use mode `0400` or `0600`
for the import, metadata, policies, credential values and optional
certificate-only PEM bundles. Use absolute credential paths in the metadata.
Paths must have no symlink components. Oracle uses Thin TCPS with certificate
verification. S3 uses verified HTTPS and explicit access key, secret key and
optional session token files. Keep acquisition and discovery identities and
credential paths separate. An S3 alias cannot prove remote IAM identity separation.
Verify that the site provisioned distinct IAM principals and permissions.

### S3 discovery response encoding

Set the optional `response_key_encoding` field on each discovery connection.
Omitting it selects `strict_percent`, which rejects bare plus in a provider
key or prefix. Enroll `form_urlencoded` only after verifying that the exact
provider release represents a space as a bare plus and a literal plus as
`%2B` in URL-encoded ListObjectsV2 identity fields. Verify with distinct
space and plus keys in the same directory. Incorrect enrollment can still
misidentify objects if the actual provider uses a different convention.

```json
{
  "contract": "s3-discovery-connections-v1",
  "connections": {
    "metadata-reader": {
      "endpoint_url": "https://objects.example.org",
      "region": "us-east-1",
      "addressing_style": "path",
      "principal": "discovery-reader",
      "access_key_id_file": "/private/discovery/access-key",
      "secret_access_key_file": "/private/discovery/secret-key",
      "response_key_encoding": "form_urlencoded"
    }
  }
}
```

Management loads the mode at startup. Use the existing controlled
configuration rollout to change it and restart Browse or Search pagination
after Management replacement. The field belongs only to the discovery
envelope. The deployed acquisition contracts, credentials and template
digests use their existing configuration.
[Discovery qualification](independent-data-exploration-qualification.md#qualify-s3-exact-lookup-and-search)

## Initialize and start Compose

Create a private `providers.json` mapping capability names to two approved input
files. Omit a capability to disable it. The following example enables Oracle
acquisition and S3 discovery. The other keys are `oracle-discovery` and
`s3-acquisition`, using the same entry shape.

```json
{
  "oracle-acquisition": {
    "configuration": "/private/site/oracle-enrollment.json",
    "policy": "/private/site/oracle-access-policy.json"
  },
  "s3-discovery": {
    "configuration": "/private/site/s3-discovery-connections.json",
    "policy": "/private/site/s3-discovery-policy.json"
  }
}
```

```sh
umask 077
ml-system init --profile compose --provider-config /private/site/providers.json
ml-system init --profile external --provider-config /private/site/providers.json --without-databricks
ml-system init --profile hybrid --provider-config /private/site/providers.json --without-databricks
```

Choose the one deployment profile appropriate to the site. External and Hybrid
keep the approved prebuilt image and external MLflow. Use an image built from a
revision containing the corresponding SDKs. `--without-databricks` disables only
Databricks acquisition. `--databricks-discovery` opens the existing dedicated
Databricks OAuth discovery setup on Reference or External. Hybrid keeps its
existing discovery prompt. Existing External and Hybrid dotenv files without a
saved acquisition flag retain their Databricks acquisition prompts.

Review the capability names and generated output paths, confirm the transaction,
then run the printed Compose preflight and startup commands. The initializer
owns the order of the overlays. Apply capability overlays after the selected
topology and its legacy overlays. Reference builds Management with the existing
ingestion image target; native acquisition reuses the Ingestion Worker profile.
When File Batch was not selected, the native-only overlay clears File Batch
roots. Native discovery by itself does not add an ingestion worker.

Each capability is stored under
`<private>/providers/<provider>/<acquisition|discovery>/{config,secrets}`.
Only credential-free metadata and policies go in `config`. Generated configuration
uses the application’s existing `ML_ORACLE_*`, `ML_S3_*` and
`ML_CATALOG_{ORACLE,S3}_*` environment keys and the
`/run/private/config/providers` container root. Use the generated host
`ML_*_{ACQUISITION,DISCOVERY}_DIR` values with the supplied overlays. No provider
secret values enter a dotenv file. Each service gets read-only binds and runs as
the setup UID/GID. Compose refuses to create missing bind sources.

Rerun without `--provider-config` to keep and validate the saved native selection.
Pass a new approved selection to enable another capability or disable one. An
empty selection disables all four native capabilities. The initializer leaves
historical files and source rows in place. When removing or rearranging
credential-file slots for an existing capability, use a fresh private tree or
archive superseded files outside the managed mount while that capability is
stopped. Setup refuses unexpected files in mounted directories. Existing files
with changed contents use the same explicit overwrite, backup and cancellation
workflow. Unchanged provider files keep their contents and inode.

## Prepare Kubernetes production manifests

Use the existing private site directory and
[production deployment procedure](kubernetes-enterprise-site-quickstart.md).
Add the approved capabilities in `site.json` under `enrollment` and add the
corresponding keys under `egress`. Omit both keys for a disabled capability.

```json
{
  "enrollment": {
    "oracle-acquisition": {
      "configuration": "oracle-enrollment.json",
      "policy": "oracle-access-policy.json",
      "approval": "synthetic-review-v1"
    }
  },
  "egress": {
    "oracle-acquisition": {"cidrs": ["192.0.2.10/32"], "ports": [2484]}
  }
}
```

Merge the fragment into the existing site document. It does not include the
required infrastructure egress and site settings. Metadata and policy use
distinct basenames in the site directory. Credential and CA references use
absolute paths to owner-only files directly in that same directory. Enroll the
approved actual IP ranges and exactly the distinct TCP ports from that
capability's metadata in ascending order. Standard NetworkPolicy enforces IP
ranges and ports through a supporting CNI. It does not enforce FQDN identity.
Verify DNS, restricting TLS to the enrolled hostname, and appropriate CIDR
updates when endpoints change.

Generate a reviewed backend plan using the existing offline command and run the
read-only live preflight against an approved context before applying it.

```sh
python -m scripts.k8s_production --input var/site-input --output var/site-offline
python -m scripts.k8s_production --input var/site-input --output var/site-reviewed --live-context "$APPROVED_CONTEXT"
```

The existing production preparer emits content-addressed immutable Secrets and
NetworkPolicies. Init containers receive only their role's material and
validate the Kubernetes atomic writer target, reject escaped or symlinked
entries, bound the files, and publish owned mode `0400` regular files into
the existing role-private tmpfs. Each Secret is bounded to 1 MiB of decoded
material. The application sees the private copy through its existing volume,
which keeps the runtime's existing no-symlink checks. Keep generated manifests
private because Kubernetes Secret base64 encoding does not encrypt the data.

| Material | Management | Ingestion Worker | Other services |
|---|---|---|---|
| Acquisition configuration and policy | Read-only | Read-only | None |
| Acquisition credentials and CA | None | Read-only | None |
| Discovery configuration, policy, credentials and CA | Read-only | None | None |

```mermaid
flowchart LR
  A[Operator-approved acquisition metadata and policy] --> M[Management]
  A --> W[Ingestion Worker]
  AS[Acquisition credentials] --> W
  D[Discovery configuration policy and credentials] --> M
  M --> S[(SQL Source Catalog and Ingestion Jobs)]
  S --> W
  W --> R[Raw Snapshot storage]
```

## Policy updates, rotation and qualification

For Compose policy-only updates, validate the complete policy against the same
enrollment, write a private temporary file in the mounted directory, and
atomically replace `policy.json`. Keep the directory itself in place. Policy
checks read the visible revision for each authorization. Revocation before
worker acquisition blocks that job from acquiring new records. Existing worker
checkpoints govern staged and prepared publication. Kubernetes copies immutable
projected input at init, so prepare a new private plan and replace the affected
Pods to distribute policy changes. For urgent revocation, stop or quiesce the
old affected workload before restoring access on the new revision.

For credentials or a CA, stage replacements with the same owner and private
modes, retain the approved principal identity and use the initializer or site
preparer to validate the revision. Recreate the affected Compose services, or
roll out Pods onto a newly prepared immutable Secret. Verify current catalog
reads or one authorized ingestion through Management. Revoke superseded
credentials after the affected workload uses the new revision. Oracle password
rotation and S3 key or session token rotation retain identity for the same
approved principal. Endpoint, Oracle principal, S3 principal alias or template
changes require reapproval and a new immutable source version. Rotate
discovery credentials separately. Export no secret values in diagnostics.

Native S3 cursors are bounded and process-local. Expiry, eviction, Management
restart and a request reaching a different replica can invalidate continuation.
Restart the browse from authorized parent evidence. No cursor transfer or
storage service is required. A synthetic local test or successful registration
does not establish live wire compatibility, safe site capacity or production
readiness.

Install SDKs for isolated contract qualification with
`python -m pip install --require-hashes -r requirements-providers.lock`.
The production and acceptance images install that lock through the existing
build CA helper. Reference Management and Ingestion Worker use the provider
image layer when enabled. An enabled provider with a missing SDK rejects
startup. The base API target, standalone Serving image, frontend and Gateway
feature paths have no new source SDK requirement. The prebuilt production image
includes the optional SDKs for all roles sharing that image.

Run each external qualification against its own independently approved fixture.

```sh
DIE_ORACLE_LIVE_CONFIG=/private/site/oracle-live.json python -m pytest \
  tests/ml/ingestion/oracle/test_oracle_live.py::test_live_oracle_enrolled_read_only_fixture
DIE_S3_LIVE_CONFIG=/private/site/s3-live.json python -m pytest \
  tests/ml/ingestion/s3/test_s3_live.py::test_enrolled_live_object
DIE_LIVE_ORACLE_DISCOVERY=/private/site/oracle-discovery-live.json python -m pytest \
  'tests/ml/catalog/test_native_discovery_sdk.py::test_opt_in_live_native_discovery[oracle]'
DIE_LIVE_S3_DISCOVERY=/private/site/s3-discovery-live.json python -m pytest \
  'tests/ml/catalog/test_native_discovery_sdk.py::test_opt_in_live_native_discovery[s3]'
```

The Docker Backend Stack runs the controlled SDK tests. Its acceptance report
requires zero unexpected skips and records these four external cases separately
as `NOT_RUN`. Treat live provider, MinIO/AWS compatibility, enterprise
Kubernetes, integrated load and release qualification as separate evidence.

The Interactive Init and Contracts jobs require all eight provider Compose model
cases in `tests/ml/init_setup/test_provider_compose_deployment.py` on the
Docker-enabled host. Backend Stack runs the remaining initializer tests
inside its acceptance image and verifies the installed provider lock pins.
The host model checks and in-image dependency checks provide separate
evidence from a qualified deployment of the provider-enabled workloads.
