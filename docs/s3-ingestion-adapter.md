# Isolated S3-compatible batch acquisition

The `s3-object@1` adapter stages one privately enrolled UTF-8 JSONL object under
`raw-json-object-v1`. It implements the existing batch extraction port. The
registry, SQL admission, supervisor, snapshot publisher and manifest verifier
retain their existing responsibilities. Explicit manual S3 enrollment adds
this adapter and an exact template approval policy to the shared Management,
CLI and Worker composition. See
[runtime source management](runtime-source-management.md#manual-oracle-and-s3-enrollment). See the
[Compose and Kubernetes enrollment guide](deployment/multi-source-provider-enrollment.md).

## Operator enrollment

An approved connection specifies a root HTTPS endpoint, region, explicit
`path` or `virtual` addressing, connection reference and stable principal alias.
An approved template specifies its own reference, the exact connection
reference, bucket, object key and revision mode. The bucket contract accepts
3–63 lowercase DNS-label characters without dots. Keys and Version IDs are
opaque UTF-8 strings of at most 1,024 bytes without control characters. Keys
with standalone `.` or `..` segments are rejected because HTTP intermediaries
may normalize those segments. Leading and repeated slashes and literal percent
characters are preserved. Virtual addressing requires DNS and a TLS certificate
matching the bucket-qualified host. The controlled wire tests use path-style
addressing.

The SourceDefinition configuration contains exactly three fields. For example:

```json
{
  "template_ref": "example-object-v1",
  "template_digest": "<approved sha256>",
  "serialization_version": "s3-jsonl-v1"
}
```

Obtain the digest from `template.digest(connection)` during trusted enrollment.
It binds the template reference, connection reference, canonical endpoint,
region, addressing style, operator-assigned principal alias, bucket, exact key,
revision mode, Version ID and approved SHA-256 when applicable, and serialization
version. The digest excludes credential paths and values, the CA path and
timeouts. Rotate access keys or move credential files without changing the
digest when the same approved principal retains the same authority. Changing
the principal alias requires reapproval. Operators must independently establish
the alias-to-principal relationship at enrollment.

Use explicit absolute paths to regular, single-link files owned by the
worker account with mode `0600` or `0400`. Keep the access key ID, secret
access key and optional session token in separate files. Each contains one
credential with at most one trailing newline. Rotate each file by atomic
replacement and coordinate paired key rotation with the worker so it can read
a consistent set. The optional CA bundle is a separate, bounded regular file.
The client checks it through an open descriptor. Without the optional CA, the
SDK uses its default verified trust bundle. Both modes verify TLS hostnames.

The SDK receives only explicit credentials inside a spawned worker. Shared AWS
config and credential files point at `/dev/null`. SDK proxy, endpoint, region
redirect and retry behavior are constrained. The adapter checks the final
origin, method, path and version query before each send and rejects non-success
responses before the SDK can buffer an unbounded error body, redirect or
perform an auxiliary bucket probe. This hook uses the pinned botocore
transport interface. Re-run wire qualification when upgrading the SDK.
Network requests are limited to HEAD and GET for the approved object.
Grant `s3:GetObjectVersion` for pinned versions and `s3:GetObject` for
content-pinned reads as the site policy requires. Scope the grant to the
approved objects. DNS, listener and proxy trust, network egress restrictions
and real IAM policy validation remain site responsibilities.

## Revision modes

- `version` requires a non-null approved `version_id`. Both HEAD and GET
  carry that exact ID, and both responses must return it. An optional approved
  `expected_sha256` is verified against the staged bytes.
- `content` requires `expected_sha256` and omits a Version ID. HEAD must
  produce a strong quoted ETag, which GET receives unchanged in `If-Match`.
  The GET metadata must agree with HEAD and the complete staged SHA-256 must
  equal the approved hash. The ETag is an opaque conditional validator,
  including multipart ETags. This mode verifies the acquired bytes and does
  not establish that the provider keeps historical revisions.

The source revision is `s3:version:<digest>` or `s3:content:<digest>`.
The digest covers canonical JSON with `template_digest`, `revision_mode`
and `evidence`. Evidence is the approved Version ID or the verified content
SHA-256, respectively. The manifest keeps its ordinary content digest.
Raw credential, endpoint, bucket, key, Version ID and ETag values remain
outside durable source and snapshot metadata.

## Bounds and cleanup

The adapter checks tenant, approved limits and owner/cancellation control
before acquisition. It requires valid and agreeing lengths, checks actual
bytes and counts records, and streams chunks at most 64 KiB to the existing
strict JSONL stager. That stager validates line size, encoding, JSON object
structure and empty inputs. Partial or encoded responses and mismatched
digests fail without publication. Completeness refers to the HTTP entity
defined by HTTP framing, including the SDK's short-body checks.

One monotonic deadline covers approval resolution, credential reads, client
setup, transport, staging, integrity and the final check. A spawned Linux
worker isolates blocked SDK calls, and bounded socket frames let the caller
check ownership and cancellation during partial reads. The client closes
response and SDK handles, and the parent reaps the worker or terminates it
after cancellation or failure. Local kernel I/O and process teardown may add
latency outside the guarded segments. Ending the local worker does not imply
that a provider stopped servicing an already received request.

Confirmed TLS, credential and access failures use `SourceRejected`. A
confirmed unavailable version, failed precondition or changed evidence uses
`SourceChanged`. An ambiguous object-not-found response is a rejection.
Transient service and transport failures use existing retryable acquisition
categories. The existing Supervisor owns retries. No raw SDK exception
messages cross the worker boundary.

## Independent verification

Use the repository's Python environment with an isolated optional dependency
enrollment. The controlled protocol tests use boto3 1.42.42 and botocore
1.42.42. Existing File and Databricks ingestion do not require those packages.

```sh
python -m pip install 'boto3==1.42.42' 'botocore==1.42.42'
python scripts/check_ingestion.py
python -m pytest tests/ml/ingestion/s3 -q -rs
```

The controlled tests use a synthetic certificate on a loopback HTTPS
listener and real SDK calls. For live qualification, use only an authorized
read-only, pre-enrolled synthetic fixture outside Git. Set the fixture mode to
`0600`. Replace all synthetic placeholders and keep the enclosing directory
private. Here is a version-pinned fixture. To test content-pinned acquisition
in a separate run, set `revision_mode` to `content`, omit `version_id`,
and add `expected_sha256` to the template with the same approved SHA-256.

```json
{
  "connection": {
    "reference": "synthetic-lab",
    "endpoint_url": "https://objects.example.org",
    "region": "us-east-1",
    "addressing_style": "path",
    "principal": "synthetic-object-reader",
    "access_key_id_file": "/private/s3/access-id",
    "secret_access_key_file": "/private/s3/key-secret",
    "session_token_file": null,
    "ca_file": "/private/s3/trust.pem",
    "connect_timeout": 5,
    "read_timeout": 10
  },
  "template": {
    "reference": "example-object-v1",
    "connection_ref": "synthetic-lab",
    "bucket": "sample-bucket",
    "key": "sensor/example.jsonl",
    "revision_mode": "version",
    "version_id": "pre-enrolled-version-id"
  },
  "content_sha256": "<approved sha256>"
}
```

```sh
DIE_S3_LIVE_CONFIG=/private/s3/fixture.json \
  python -m pytest tests/ml/ingestion/s3/test_s3_live.py -q -rs
```

Record provider and version, approved addressing and revision mode, exact
candidate, result and sanitized evidence. Record use of the pre-enrolled
object and its approved digest. Keep object identity and settings outside
Git. For bounded multi-read evidence, enroll a JSONL object larger than
64 KiB. This fixture publishes only to a disposable local snapshot directory.

Catalog Discovery, SDK packaging, initializer, Compose, Kubernetes deployment
and CI enrollment remain integration work. Provider, IAM, egress and enterprise
qualification require separate evidence.
